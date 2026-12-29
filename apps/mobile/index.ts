import { registerRootComponent } from 'expo';
import { registerGlobals } from '@livekit/react-native';
import App from './src/App';
import { initializeMobilePush } from './src/features/notifications/mobile-push';

// Register WebRTC globals safely so Expo Go / JS-only checks never crash at import time.
try {
  registerGlobals();
} catch {
  // Native WebRTC module requires a dev client or release build.
}

initializeMobilePush();
registerRootComponent(App);
