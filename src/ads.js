import { AD_CONFIG } from "./ad-config";

export function createAds(sdk, isIdle, onPrivacyChanged, now = Date.now) {
  let initialized = false;
  let allowed = false;
  let starting = null;
  let loadingInter = null;
  let interReadyAt = null;
  let rewardLoading = null;
  let rewardReadyAt = null;
  let finishAd = null;
  let started = null;
  let subscriber = null;
  let changing = false;
  let passTimer = null;
  let notify = () => {};

  let enabled = false;
  let wantsBanner = false;
  let bannerState = "none";
  let bannerGen = 0;

  const bannerOptions = {
    adId: AD_CONFIG.bannerId,
    adSize: "BANNER",
    position: "BOTTOM_CENTER",
    npa: true,
  };

  const mem = new Map();
  function read(key) {
    if (mem.has(key)) return mem.get(key);
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  function write(key, val) {
    try {
      localStorage.setItem(key, String(val));
      mem.delete(key);
    } catch {
      mem.set(key, String(val));
    }
  }

  const passUntil = () => Number(read("pr_pass_until")) || 0;
  const hasPass = () => passUntil() > now();

  function syncAccess() {
    clearTimeout(passTimer);
    const left = passUntil() - now();
    if (left > 0) {
      passTimer = setTimeout(() => {
        syncAccess();
        notify();
      }, Math.min(left + 80, 1_800_050));
    }
    const next = subscriber === false && left <= 0;
    if (enabled === next) return;
    enabled = next;
    if (enabled) {
      void preload();
    } else {
      removeBanner();
      interReadyAt = null;
      rewardReadyAt = null;
    }
  }

  function removeBanner() {
    bannerGen++;
    if (bannerState !== "none") {
      void sdk.removeBanner().catch(() => {});
    }
    bannerState = "none";
    document.body.classList.remove("has-banner");
  }

  async function updateBanner() {
    if (!enabled || !initialized || !allowed || changing) return;
    const token = bannerGen;
    const visible = wantsBanner && isIdle();
    try {
      if (visible && bannerState === "none") {
        bannerState = "loading";
        await sdk.prepareBanner(bannerOptions);
        if (token !== bannerGen) return;
        bannerState = "prepared";
      }
      const stillVisible = wantsBanner && isIdle();
      if (stillVisible && (bannerState === "prepared" || bannerState === "hidden")) {
        const fromPrepared = bannerState === "prepared";
        bannerState = "shown";
        document.body.classList.add("has-banner");
        if (fromPrepared) await sdk.showBanner(bannerOptions);
        else await sdk.resumeBanner();
      } else if (!stillVisible && bannerState === "shown") {
        bannerState = "hidden";
        document.body.classList.remove("has-banner");
        await sdk.hideBanner();
      }
    } catch {
      if (token === bannerGen) removeBanner();
    }
  }

  async function setup(requested) {
    if (!allowed) {
      const token = bannerGen;
      let info = await sdk.requestConsentInfo();
      if (!enabled || changing || token !== bannerGen) return false;
      if (
        info.status === "REQUIRED" &&
        info.isConsentFormAvailable &&
        (isIdle() || requested)
      ) {
        info = await sdk.showConsentForm();
      }
      if (!enabled || changing || token !== bannerGen) return false;
      onPrivacyChanged(info.privacyOptionsRequirementStatus === "REQUIRED");
      allowed = info.canRequestAds === true;
      if (!allowed) return false;
    }
    if (!initialized) {
      await sdk.initialize();
      for (const ev of ["interstitialAdDismissed", "onRewardedVideoAdDismissed"]) {
        await sdk.addListener(ev, () => finishAd?.(true));
      }
      for (const ev of ["interstitialAdFailedToShow", "onRewardedVideoAdFailedToShow"]) {
        await sdk.addListener(ev, () => finishAd?.(false));
      }
      await sdk.addListener("interstitialAdShowed", () => started?.());
      initialized = true;
    }
    return enabled && !changing && allowed;
  }

  function start(requested = false) {
    return (starting ??= setup(requested)
      .catch(() => false)
      .finally(() => {
        starting = null;
      }));
  }

  function preload() {
    if (!enabled || changing) return Promise.resolve(false);
    if (loadingInter) return loadingInter;
    if (interReadyAt !== null && now() - interReadyAt < 50 * 60_000) {
      void updateBanner();
      return Promise.resolve(true);
    }
    interReadyAt = null;
    loadingInter = (async () => {
      if (!(await start())) return false;
      void updateBanner();
      await sdk.prepareInterstitial({ adId: AD_CONFIG.interstitialId, npa: true });
      if (!enabled || changing) return false;
      interReadyAt = now();
      return true;
    })()
      .catch(() => false)
      .finally(() => {
        loadingInter = null;
      });
    return loadingInter;
  }

  async function present(rewarded) {
    if (!enabled || document.hidden || changing || !allowed || finishAd) return false;
    let timer;
    const closed = new Promise((resolve) => {
      finishAd = resolve;
    });
    const timeout = new Promise((resolve) => {
      started = () => {
        clearTimeout(timer);
        timer = setTimeout(() => resolve(false), 120_000);
      };
      if (rewarded) started();
      else timer = setTimeout(() => resolve(false), 3_500);
    });
    try {
      const result = rewarded
        ? sdk.showRewardVideoAd().then((r) => r?.amount > 0)
        : sdk.showInterstitial().then(() => true);
      return await Promise.race([
        Promise.all([result, closed]).then(([ok, dismissed]) => ok && dismissed),
        timeout,
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      started = finishAd = null;
    }
  }

  function canShowInterstitial() {
    if (!enabled || changing || document.hidden) return null;
    const time = now();
    const day = new Date(time).toDateString();
    const count = read("pr_ad_day") === day ? Number(read("pr_ad_count")) || 0 : 0;
    const last = Number(read("pr_last_ad")) || 0;
    if (count >= AD_CONFIG.maxInterstitialsPerDay) return null;
    if (time - last < AD_CONFIG.interstitialCooldownMs) return null;
    return { day, count };
  }

  return {
    subscription(isPro) {
      subscriber = isPro;
      syncAccess();
    },
    passUntil,
    hasPass,
    onChange(fn) {
      notify = fn;
    },
    banner(visible) {
      wantsBanner = visible;
      if (visible && enabled && (!allowed || bannerState === "none")) {
        void preload();
      }
      void updateBanner();
    },
    async showInterstitialIfReady() {
      const slot = canShowInterstitial();
      if (!slot) return false;
      if (interReadyAt === null || now() - interReadyAt >= 50 * 60_000) {
        void preload();
        return false;
      }
      interReadyAt = null;
      const shown = await present(false);
      if (shown) {
        write("pr_last_ad", String(now()));
        write("pr_ad_day", slot.day);
        write("pr_ad_count", String(slot.count + 1));
      }
      void preload();
      return shown;
    },
    async unlockPass(stillOpen) {
      if (!enabled || changing || finishAd || rewardLoading) return false;
      try {
        if (!(await start(true)) || !stillOpen()) return false;
        if (!rewardReadyAt || now() - rewardReadyAt >= 50 * 60_000) {
          rewardLoading = sdk.prepareRewardVideoAd({
            adId: AD_CONFIG.rewardedId,
            npa: true,
          });
          await rewardLoading;
          rewardReadyAt = now();
        }
        if (!stillOpen()) return false;
        rewardReadyAt = null;
        if (!(await present(true))) return false;
        write("pr_pass_until", String(now() + AD_CONFIG.rewardPassMinutes * 60_000));
        syncAccess();
        notify();
        return true;
      } catch {
        return false;
      } finally {
        rewardLoading = null;
      }
    },
    async privacy() {
      if (changing || !isIdle()) return false;
      changing = true;
      removeBanner();
      try {
        await Promise.allSettled([starting, loadingInter, rewardLoading]);
        removeBanner();
        rewardReadyAt = null;
        interReadyAt = null;
        allowed = false;
        await sdk.showPrivacyOptionsForm();
        return true;
      } catch {
        return false;
      } finally {
        changing = false;
        void preload();
      }
    },
  };
}
