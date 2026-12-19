import { Capacitor, registerPlugin } from "@capacitor/core";
import { AD_CONFIG } from "./ad-config";
import { t, getLang } from "./i18n";

const Store = registerPlugin("PingRadarStore");
const isIos = Capacitor.getPlatform() === "ios";

export function createMembership(ads, onStateChanged) {
  let active = isIos ? null : false;
  let revision = 0;
  let dialog = null;

  function isPro() {
    return active === true;
  }

  function hasFullAccess() {
    return active === true || (ads ? ads.hasPass() : false);
  }

  function emitChange() {
    ads?.subscription(active);
    onStateChanged?.();
    renderDialog();
  }

  ads?.onChange(() => {
    onStateChanged?.();
    renderDialog();
  });

  async function refresh() {
    if (!isIos) {
      active = false;
      emitChange();
      return;
    }
    const cur = ++revision;
    try {
      const res = await Store.status();
      if (cur !== revision) return;
      active = typeof res.active === "boolean" ? res.active : null;
    } catch {
      if (cur !== revision) return;
      active = null;
    }
    emitChange();
  }

  function renderDialog() {
    if (!dialog) return;
    const until = ads?.passUntil() || 0;
    const passActive = until > Date.now() && !active;
    const rewardBtn = dialog.querySelector("#pr-reward-btn");
    const passNote = dialog.querySelector("#pr-pass-note");
    const offersBox = dialog.querySelector("#pr-offers");
    const manageBtn = dialog.querySelector("#pr-manage-btn");
    const renewalNote = dialog.querySelector("#pr-renewal");
    const subLead = dialog.querySelector("#pr-sub-lead");

    if (rewardBtn) rewardBtn.hidden = (isIos && !ads) || active !== false || passActive;
    if (passNote) {
      passNote.textContent = passActive
        ? t("passActiveNote", {
            time: new Date(until).toLocaleTimeString(getLang(), {
              hour: "2-digit",
              minute: "2-digit",
            }),
          })
        : "";
    }
    if (offersBox) offersBox.hidden = !!active;
    if (manageBtn) manageBtn.hidden = !active;
    if (renewalNote) renewalNote.hidden = !!active;
    if (subLead) {
      subLead.textContent = active ? t("proActiveNote") : t("proBenefits");
    }
  }

  function open({ contextTitle = null, onUnlocked = null } = {}) {
    if (dialog) dialog.close();
    const box = document.createElement("dialog");
    dialog = box;
    box.className = "sheet pro-sheet";
    box.innerHTML = `
      <div class="sheet-head">
        <h2>${contextTitle || t("unlockTitle")}</h2>
        <button class="icon-btn" id="pr-close" aria-label="${t("close")}">✕</button>
      </div>
      <p class="sheet-sub" id="pr-sub-lead"></p>
      <p class="pass-note" id="pr-pass-note"></p>
      <button class="btn btn-emerald" id="pr-reward-btn">
        ▶ ${t("watchVideoBtn", { n: AD_CONFIG.rewardPassMinutes })}
      </button>
      <div class="offers-stack" id="pr-offers">
        <button class="btn btn-plan featured" id="pr-yearly" disabled>
          <span class="plan-badge">${t("bestValue")}</span>
          <span class="plan-label">…</span>
        </button>
        <button class="btn btn-plan" id="pr-weekly" disabled>
          <span class="plan-label">…</span>
        </button>
      </div>
      <button class="btn btn-secondary" id="pr-manage-btn" hidden>${t("manageSub")}</button>
      <p class="status-line" id="pr-status" role="status"></p>
      <p class="legal-note" id="pr-renewal">${t("proRenewalNote")}</p>
      <div class="sheet-footer-links">
        <button class="text-link" id="pr-restore">${t("restorePurchases")}</button>
        <span>·</span>
        <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" target="_blank" rel="noopener">${t("termsLink")}</a>
        <span>·</span>
        <a href="https://javidalishov700-blip.github.io/pingradar-ios/privacy.html" target="_blank" rel="noopener">${t("privacyLink")}</a>
      </div>
    `;

    const status = box.querySelector("#pr-status");
    const yearlyBtn = box.querySelector("#pr-yearly");
    const weeklyBtn = box.querySelector("#pr-weekly");
    let prices = {};
    let pending = false;

    function syncButtons() {
      weeklyBtn.disabled = pending || !prices.weekly;
      yearlyBtn.disabled = pending || !prices.yearly;
      for (const sel of ["#pr-reward-btn", "#pr-manage-btn", "#pr-restore"]) {
        const el = box.querySelector(sel);
        if (el) el.disabled = pending;
      }
    }

    box.onclose = () => {
      box.remove();
      if (dialog === box) dialog = null;
      onStateChanged?.();
    };

    box.onclick = async (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.id === "pr-close") return box.close();
      if (pending) return;
      pending = true;
      syncButtons();
      status.textContent = "";

      try {
        if (btn.id === "pr-reward-btn") {
          status.textContent = t("watchVideoLoading");
          const ok = ads
            ? await ads.unlockPass(() => box.open && dialog === box)
            : true;
          if (ok) {
            box.close();
            onUnlocked?.();
          } else {
            status.textContent = t("watchVideoFailed");
          }
          return;
        }
        if (btn.id === "pr-manage-btn") {
          await Store.manage();
          await refresh();
          return;
        }
        if (btn.id === "pr-restore") {
          if (isIos) await Store.restore();
          await refresh();
          if (active === false) status.textContent = t("restoreNone");
          else if (active === true) {
            box.close();
            onUnlocked?.();
          }
          return;
        }
        if (btn.id === "pr-weekly" || btn.id === "pr-yearly") {
          const { result } = await Store.subscribe({
            plan: btn.id === "pr-yearly" ? "yearly" : "weekly",
          });
          if (result === "pending") {
            status.textContent = t("awaitingApproval");
            return;
          }
          if (result !== "verified") return;
          await refresh();
          if (!active) {
            await new Promise((r) => setTimeout(r, 400));
            await refresh();
            if (!active) {
              active = true;
              emitChange();
            }
          }
          box.close();
          onUnlocked?.();
        }
      } catch {
        status.textContent = t("storeUnavailable");
      } finally {
        pending = false;
        syncButtons();
      }
    };

    document.body.append(box);
    renderDialog();
    box.showModal();
    onStateChanged?.();

    if (isIos) {
      Store.offer()
        .then((offer) => {
          prices = offer.prices || {};
          if (!prices.weekly && !prices.yearly) throw new Error();
          yearlyBtn.hidden = !prices.yearly;
          weeklyBtn.hidden = !prices.weekly;
          if (prices.yearly) {
            yearlyBtn.querySelector(".plan-label").textContent = t(
              "proSubscribeYearly",
              { price: prices.yearly },
            );
          }
          if (prices.weekly) {
            weeklyBtn.querySelector(".plan-label").textContent = t(
              "proSubscribeWeekly",
              { price: prices.weekly },
            );
          }
          syncButtons();
        })
        .catch(() => {
          yearlyBtn.querySelector(".plan-label").textContent = t("plansUnavailable");
          weeklyBtn.hidden = true;
        });
    } else {
      prices = { weekly: "$2.99", yearly: "$19.99" };
      yearlyBtn.querySelector(".plan-label").textContent = t("proSubscribeYearly", {
        price: prices.yearly,
      });
      weeklyBtn.querySelector(".plan-label").textContent = t("proSubscribeWeekly", {
        price: prices.weekly,
      });
      syncButtons();
    }
  }

  if (isIos) {
    void Store.addListener("changed", refresh).catch(() => {});
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh();
  });
  setInterval(() => {
    if (!document.hidden) {
      if (ads?.hasPass()) onStateChanged?.();
    }
  }, 30_000);
  setInterval(() => {
    if (!document.hidden) void refresh();
  }, 300_000);

  void refresh();

  return {
    isPro,
    hasFullAccess,
    open,
    refresh,
  };
}
