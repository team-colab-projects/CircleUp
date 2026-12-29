module.exports = ({ config }) => {
  const androidFile = process.env.FIREBASE_ANDROID_GOOGLE_SERVICES_FILE;
  const iosFile = process.env.FIREBASE_IOS_GOOGLE_SERVICES_FILE;
  if (!androidFile && !iosFile) return config;

  return {
    ...config,
    android: { ...config.android, ...(androidFile && { googleServicesFile: androidFile }) },
    ios: {
      ...config.ios,
      ...(iosFile && { googleServicesFile: iosFile }),
      bundleIdentifier: 'app.circleup.mobile',
    },
    plugins: [
      ...config.plugins,
      '@react-native-firebase/app',
      '@react-native-firebase/messaging',
      ['expo-notifications', { defaultChannel: 'circleup-updates' }],
      ['expo-build-properties', {
        ios: { useFrameworks: 'static', forceStaticLinking: ['RNFBApp', 'RNFBMessaging'] },
      }],
    ],
  };
};
