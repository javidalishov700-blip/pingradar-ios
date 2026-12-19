// PingRadar AdMob iOS configuration.
// IMPORTANT: These defaults use Google's official iOS TEST ad units so TestFlight
// renders real test ads immediately. Before App Store release, create "PingRadar"
// in AdMob and replace the 3 unit IDs below AND GADApplicationIdentifier in
// ios/App/App/Info.plist with your production PingRadar IDs.
export const AD_CONFIG = {
  bannerId: "ca-app-pub-3940256099942544/2934735716",
  interstitialId: "ca-app-pub-3940256099942544/4411468910",
  rewardedId: "ca-app-pub-3940256099942544/1712485313",
  rewardPassMinutes: 20,
  interstitialCooldownMs: 150_000,
  maxInterstitialsPerDay: 6,
};
