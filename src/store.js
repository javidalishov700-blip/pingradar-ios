import { Capacitor, registerPlugin } from "@capacitor/core";
import { AD_CONFIG } from "./ad-config";
import { t, getLang } from "./i18n";

const Store = registerPlugin("PingRadarStore");
const isIos = Capacitor.getPlatform() === "ios";

const PERIOD_KEYS = {
  yearly: "perYear",
  monthly: "perMonth",
  weekly: "perWeek",
};

const TITLE_KEYS = {
  yearly: "planYearlyTitle",
  monthly: "planMonthlyTitle",
  weekly: "planWeeklyTitle",
};

export function createMembership(ads, onStateChanged) {
  let active = isIos ? null : false;
  let revision = 0;
  let dialog = null;

  function isPro() {
    return active === true;
  }

  function getPassUntil() {
    if (ads) return ads.passUntil();
    try {
      return Number(localStorage.getItem("pr_pass_until")) || 0;
    } catch {
      return 0;
    }
  }

  function hasFullAccess() {
    return active === true || getPassUntil() > Date.now();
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

  // Compute genuine savings percentage strictly from live StoreKit prices (never hardcoded)
  function computeSavings(plans) {
    const out = {};
    const wk = plans.weekly?.price || 0;
    const mo = plans.monthly?.price || 0;
    const yr = plans.yearly?.price || 0;
    if (yr > 0 && mo > 0) {
      const pct = Math.round((1 - yr / (mo * 12)) * 100);
      if (pct >= 10 && pct <= 90) out.yearly = pct;
    } else if (yr > 0 && wk > 0) {
      const pct = Math.round((1 - yr / (wk * 52)) * 100);
      if (pct >= 10 && pct <= 90) out.yearly = pct;
    }
    if (mo > 0 && wk > 0) {
      const pct = Math.round((1 - mo / (wk * 4.333)) * 100);
      if (pct >= 10 && pct <= 90) out.monthly = pct;
    }
    return out;
  }

  function renderDialog() {
    if (!dialog) return;
    const until = getPassUntil();
    const passActive = until > Date.now() && !active;
    const rewardWrap = dialog.querySelector("#pr-reward-wrap");
    const passNote = dialog.querySelector("#pr-pass-note");
    const paywallBody = dialog.querySelector("#pr-paywall-body");
    const manageBtn = dialog.querySelector("#pr-manage-btn");
    const renewalNote = dialog.querySelector("#pr-renewal");
    const subLead = dialog.querySelector("#pr-sub-lead");

    if (rewardWrap) rewardWrap.hidden = (isIos && !ads) || active !== false || passActive;
    if (passNote) {
      passNote.hidden = !passActive;
      passNote.textContent = passActive
        ? t("passActiveNote", {
            time: new Date(until).toLocaleTimeString(getLang(), {
              hour: "2-digit",
              minute: "2-digit",
            }),
          })
        : "";
    }
    if (paywallBody) paywallBody.hidden = !!active;
    if (manageBtn) manageBtn.hidden = !active;
    if (renewalNote) renewalNote.hidden = !!active;
    if (subLead) {
      subLead.textContent = active ? t("proActiveNote") : t("unlockLead");
    }
  }

  function open({ contextTitle = null, onUnlocked = null } = {}) {
    if (dialog) dialog.close();
    const box = document.createElement("dialog");
    dialog = box;
    box.className = "sheet pro-sheet";
    box.innerHTML = `
      <div class="sheet-grabber" aria-hidden="true"></div>
      <div class="sheet-head">
        <h2>${contextTitle || t("unlockTitle")}</h2>
        <button class="icon-btn" id="pr-close" aria-label="${t("close")}">✕</button>
      </div>
      <p class="sheet-sub" id="pr-sub-lead"></p>
      <p class="pass-note" id="pr-pass-note" hidden></p>

      <div id="pr-paywall-body">
        <div class="plan-grid" id="pr-plans">
          ${["yearly", "monthly", "weekly"]
            .map(
              (key) => `
            <button type="button" class="plan-option" data-plan="${key}" hidden>
              <div class="plan-left">
                <span class="plan-radio"></span>
                <div class="plan-meta">
                  <div class="plan-title-row">
                    <strong>${t(TITLE_KEYS[key])}</strong>
                    <span class="save-chip" data-save="${key}" hidden></span>
                    <span class="trial-chip" data-trial="${key}" hidden></span>
                  </div>
                  <span class="plan-sub" data-sub="${key}"></span>
                </div>
              </div>
              <div class="plan-price" data-price="${key}">…</div>
            </button>`,
            )
            .join("")}
        </div>
        <button class="btn btn-emerald btn-block" id="pr-cta" disabled>…</button>
        <p class="cta-subline" id="pr-cta-sub"></p>
      </div>

      <button class="btn btn-secondary btn-block" id="pr-manage-btn" hidden>${t("manageSub")}</button>

      <div id="pr-reward-wrap">
        <div class="or-divider"><span>${t("orDivider")}</span></div>
        <button class="btn btn-secondary btn-block" id="pr-reward-btn">
          ▶ ${t("watchVideoBtn", { n: AD_CONFIG.rewardPassMinutes })}
        </button>
      </div>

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
    const ctaBtn = box.querySelector("#pr-cta");
    const ctaSub = box.querySelector("#pr-cta-sub");
    let plans = {};
    let selectedPlan = "yearly";
    let pending = false;

    function selectPlan(key) {
      if (!plans[key]) return;
      selectedPlan = key;
      for (const el of box.querySelectorAll(".plan-option")) {
        el.classList.toggle("selected", el.dataset.plan === selectedPlan);
      }
      const p = plans[selectedPlan];
      const period = t(PERIOD_KEYS[selectedPlan]);
      if (p.trialDays > 0) {
        ctaBtn.textContent = t("ctaStartTrial", { n: p.trialDays });
        ctaSub.textContent = t("trialSubline", {
          n: p.trialDays,
          price: p.displayPrice,
          period,
        });
      } else {
        ctaBtn.textContent = t("ctaContinue", { price: `${p.displayPrice} ${period}` });
        ctaSub.textContent = t("paidSubline", { price: p.displayPrice, period });
      }
      syncButtons();
    }

    function applyPlans(loaded) {
      plans = loaded || {};
      const savings = computeSavings(plans);
      const order = ["yearly", "monthly", "weekly"];
      let firstAvailable = null;

      for (const key of order) {
        const row = box.querySelector(`.plan-option[data-plan="${key}"]`);
        const info = plans[key];
        if (!info) {
          row.hidden = true;
          continue;
        }
        if (!firstAvailable) firstAvailable = key;
        row.hidden = false;
        box.querySelector(`[data-price="${key}"]`).textContent = info.displayPrice;
        box.querySelector(`[data-sub="${key}"]`).textContent = t(PERIOD_KEYS[key]);

        const saveEl = box.querySelector(`[data-save="${key}"]`);
        if (savings[key]) {
          saveEl.hidden = false;
          saveEl.textContent = t("saveBadge", { n: savings[key] });
        } else {
          saveEl.hidden = true;
        }

        const trialEl = box.querySelector(`[data-trial="${key}"]`);
        if (info.trialDays > 0) {
          trialEl.hidden = false;
          trialEl.textContent = t("trialPill", { n: info.trialDays });
        } else {
          trialEl.hidden = true;
        }
      }

      if (firstAvailable) {
        selectPlan(plans.yearly ? "yearly" : firstAvailable);
      } else {
        ctaBtn.textContent = t("plansUnavailable");
        ctaBtn.disabled = true;
      }
    }

    function syncButtons() {
      ctaBtn.disabled = pending || !plans[selectedPlan];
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
      const planBtn = e.target.closest(".plan-option");
      if (planBtn && !pending) {
        selectPlan(planBtn.dataset.plan);
        return;
      }

      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.id === "pr-close") return box.close();
      if (pending) return;

      if (btn.id === "pr-reward-btn" || btn.id === "pr-manage-btn" || btn.id === "pr-restore" || btn.id === "pr-cta") {
        pending = true;
        syncButtons();
        status.textContent = "";
      } else {
        return;
      }

      try {
        if (btn.id === "pr-reward-btn") {
          status.textContent = t("watchVideoLoading");
          let ok = false;
          if (ads) {
            ok = await ads.unlockPass(() => box.open && dialog === box);
          } else {
            try {
              localStorage.setItem(
                "pr_pass_until",
                String(Date.now() + AD_CONFIG.rewardPassMinutes * 60_000),
              );
            } catch {}
            ok = true;
            onStateChanged?.();
          }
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
        if (btn.id === "pr-cta") {
          if (!isIos) {
            active = true;
            emitChange();
            box.close();
            onUnlocked?.();
            return;
          }
          const { result } = await Store.subscribe({ plan: selectedPlan });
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
        .then((offer) => applyPlans(offer.plans || {}))
        .catch(() => {
          ctaBtn.textContent = t("plansUnavailable");
          ctaBtn.disabled = true;
        });
    } else {
      // Realistic preview of the 3-plan pricing + dynamic 3-day trial & real computed savings
      applyPlans({
        yearly: { displayPrice: "$24.99", price: 24.99, trialDays: 3 },
        monthly: { displayPrice: "$6.99", price: 6.99, trialDays: 3 },
        weekly: { displayPrice: "$2.99", price: 2.99, trialDays: 0 },
      });
    }
  }

  if (isIos) {
    void Store.addListener("changed", refresh).catch(() => {});
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh();
  });
  setInterval(() => {
    if (!document.hidden && ads?.hasPass()) onStateChanged?.();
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
