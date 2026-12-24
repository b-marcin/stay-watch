import smtplib
from datetime import date
from email.message import EmailMessage
from unittest.mock import patch

import pytest

from stay_watch.config import Secrets, load_secrets
from stay_watch.model import AlertHit, Catalog, OfferInfo, StayResult
from stay_watch.notify import MailError, MailUncertain, booking_url, build_alert_message, build_search_message, deliver
from tests.support import make_alert, make_quote, make_search, stay


def test_alert_email_includes_the_deep_link_and_the_price():
    found = stay("2026-12-04", "2026-12-06")
    search = make_search(
        id="winter-weekends",
        name="Winter weekends",
        alert=make_alert(under=130_000),
        window_start=date(2026, 12, 1),
        window_end=date(2026, 12, 8),
    )
    quote = make_quote(127_000, found, offer_id=5, room_id=8, profile_id=3, rooms_left=13)
    catalog = Catalog(
        {5: OfferInfo("Oferta bezzwrotna", "breakfast", "non-refundable", ((3, "non-refundable"),))},
        {8: "Standard Room"},
    )
    secrets = Secrets(
        slug="examplehotel",
        terms=("Example Hotel", "examplehotel"),
        smtp_user=None,
        smtp_password=None,
        alert_to="guest@example.com",
        smtp_host="smtp.gmail.com",
        smtp_port=465,
        dry_run=True,
    )
    from stay_watch.alerts import evaluate

    hits = evaluate(search, [StayResult(found, quote, 1)], {found.key: None}, {}, {})
    message = build_alert_message(secrets, hits, {search.id: search}, catalog)
    plain = message.get_body(preferencelist=("plain",)).get_content()
    assert message["Subject"] == "1 stay under 1 300 zł: Fri 4 Dec → Sun 6 Dec 1 270 zł"
    assert "1 270 zł" in plain
    assert "under 1 300 zł" in plain
    assert "last emailed" not in plain
    assert "was " not in plain
    assert booking_url("examplehotel", found, 2) in plain
    assert "https://booking.profitroom.com/pl/examplehotel/pricelist/rooms?check-in=2026-12-04&check-out=2026-12-06&r1_adults=2&currency=PLN" in plain
    assert "Oferta bezzwrotna" in plain
    html = message.get_body(preferencelist=("html",)).get_content()
    assert "examplehotel" in html
    assert "under 1 300 zł" in html


def test_alert_email_names_the_last_emailed_price():
    found = stay("2026-12-04", "2026-12-06")
    search = make_search(name="Winter weekends", alert=make_alert(under=130_000, again_cheaper_by=5_000))
    quote = make_quote(100_000, found)
    hit = AlertHit(search.id, StayResult(found, quote, 1), 140_000, 110_000)
    secrets = Secrets(
        slug="examplehotel",
        terms=(),
        smtp_user=None,
        smtp_password=None,
        alert_to="guest@example.com",
        smtp_host="smtp.gmail.com",
        smtp_port=465,
        dry_run=True,
    )
    message = build_alert_message(secrets, [hit], {search.id: search}, Catalog({}, {}))
    plain = message.get_body(preferencelist=("plain",)).get_content()
    assert "under 1 300 zł" in plain
    assert "last emailed 1 100 zł" in plain
    assert "was " not in plain


def test_search_email_lists_sold_out_dates_in_both_formats_when_showing_all():
    secrets = load_secrets({"HOTEL_SLUG": "examplehotel", "DRY_RUN": "1"})
    priced = stay("2026-12-04", "2026-12-06")
    sold = stay("2026-12-11", "2026-12-13")
    results = [StayResult(priced, make_quote(120_000, priced), 1), StayResult(sold, None, 0)]
    message = build_search_message(secrets, make_search(top=None), results, Catalog({}, {}))
    for kind in ("plain", "html"):
        body = message.get_body(preferencelist=(kind,)).get_content()
        assert "Fri 11 Dec" in body
        assert "sold out" in body.lower()
        assert "1 200 zł" in body
        assert "check-in=2026-12-11" not in body

    message = build_search_message(secrets, make_search(top=3), [results[1]], Catalog({}, {}))
    for kind in ("plain", "html"):
        assert "sold out" in message.get_body(preferencelist=(kind,)).get_content().lower()


@pytest.mark.parametrize(("problem", "expected"), [
    (smtplib.SMTPDataError(451, b"temporarily rejected"), MailError),
    (smtplib.SMTPDataError(-1, b"malformed final reply"), MailUncertain),
    (smtplib.SMTPNotSupportedError("no SMTPUTF8"), MailError),
    (smtplib.SMTPServerDisconnected("lost during send"), MailUncertain),
    (None, None),
])
def test_smtp_cleanup_never_changes_the_submission_outcome(problem, expected):
    secrets = load_secrets({
        "HOTEL_SLUG": "examplehotel", "SMTP_USER": "guest@example.org", "SMTP_PASSWORD": "fake",
    })
    with patch("stay_watch.notify.smtplib.SMTP_SSL") as connect:
        smtp = connect.return_value
        smtp.send_message.side_effect = problem
        smtp.quit.side_effect = OSError("disconnected")
        smtp.close.side_effect = OSError("already closed")
        if expected is None:
            deliver(secrets, EmailMessage())
        else:
            with pytest.raises(expected) as result:
                deliver(secrets, EmailMessage())
            assert type(result.value) is expected
        smtp.send_message.assert_called_once()
