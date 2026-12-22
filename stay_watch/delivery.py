"""Durable delivery intent. Only confirmed acceptance advances alerts_sent."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from email.message import EmailMessage

from stay_watch.config import Secrets
from stay_watch.notify import MailUncertain
from stay_watch.store import Store


class RecordedFailure(Exception):
    """The scan already recorded its outcome. Do not count this exception again."""


@dataclass
class Delivery:
    store: Store
    secrets: Secrets
    send: Callable[[Secrets, EmailMessage], None]

    def dispatch(self, state: dict, message: EmailMessage, *, kind: str, prices: dict | None = None) -> None:
        if self.secrets.dry_run:
            self.send(self.secrets, message)
            return

        # The runner can disappear after SMTP accepts mail. Save a conservative
        # replay guard first. Never label an unconfirmed attempt as delivered.
        intent = state.copy()
        if prices:
            uncertain = {key: values.copy() for key, values in state["unconfirmed_alerts"].items()}
            for search_id, bucket in prices.items():
                uncertain.setdefault(search_id, {}).update(bucket)
            intent["unconfirmed_alerts"] = uncertain
        else:
            intent.pop(f"{kind}_notice_pending", None)
            intent["unconfirmed_notice"] = kind
        self.store.save_state(intent)
        try:
            self.store.checkpoint()
            self.send(self.secrets, message)
        except MailUncertain as exc:
            raise RecordedFailure("mail acceptance uncertain, automatic replay suppressed") from exc
        except Exception:
            # A definite failure before acceptance leaves a retryable intent.
            self.store.save_state(state)
            raise

        if prices:
            for search_id, bucket in prices.items():
                state["alerts_sent"].setdefault(search_id, {}).update(bucket)
            unconfirmed = {
                search_id: {key: price for key, price in bucket.items() if key not in prices.get(search_id, {})}
                for search_id, bucket in state["unconfirmed_alerts"].items()
            }
            state["unconfirmed_alerts"] = {search_id: bucket for search_id, bucket in unconfirmed.items() if bucket}
            state["alert_baselines"] = {}
        else:
            state.pop(f"{kind}_notice_pending", None)
            state.pop("unconfirmed_notice", None)
        try:
            self.store.save_state(state)
        except Exception as exc:
            raise RecordedFailure("mail accepted, could not save the receipt") from exc
