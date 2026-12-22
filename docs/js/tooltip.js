/* One shared tooltip for every element with data-tip, and for the charts. */
export function createTooltip(window) {
  const { document } = window;
  var tipEl = document.getElementById("tip");
  var tipMain = document.getElementById("tipMain");
  var tipSub = document.getElementById("tipSub");

  function showTip(rect, main, sub) {
    tipMain.textContent = main || "";
    tipSub.textContent = sub || "";
    tipEl.hidden = false;
    var w = tipEl.offsetWidth;
    var h = tipEl.offsetHeight;
    var cx = (rect.left + rect.right) / 2;
    var top = rect.top - h - 8;
    if (top < 8) top = rect.bottom + 8;
    var left = Math.min(Math.max(8, cx - w / 2), window.innerWidth - w - 8);
    tipEl.style.left = left + "px";
    tipEl.style.top = top + "px";
  }

  function hideTip() {
    tipEl.hidden = true;
  }

  function tipTarget(node) {
    return node && node.closest ? node.closest("[data-tip]") : null;
  }

  document.addEventListener("pointerover", function (event) {
    if (event.pointerType && event.pointerType !== "mouse") return;
    var target = tipTarget(event.target);
    if (target) showTip(target.getBoundingClientRect(), target.getAttribute("data-tip"), "");
  });
  document.addEventListener("pointerout", function (event) {
    var target = tipTarget(event.target);
    if (target && !target.contains(event.relatedTarget)) hideTip();
  });
  document.addEventListener("pointerdown", function (event) {
    var target = tipTarget(event.target);
    if (target && event.pointerType === "touch") showTip(target.getBoundingClientRect(), target.getAttribute("data-tip"), "");
    else if (!target) hideTip();
  }, true);
  document.addEventListener("focusin", function (event) {
    var target = tipTarget(event.target);
    if (target && event.target.matches(":focus-visible")) showTip(target.getBoundingClientRect(), target.getAttribute("data-tip"), "");
  });
  document.addEventListener("focusout", hideTip);
  window.addEventListener("scroll", hideTip, { passive: true });

  return { showTip, hideTip };
}
