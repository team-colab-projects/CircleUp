import { Image as ExpoImage } from 'expo-image';
import { clearCircleCache } from '@circleup/circles';
import Feather from '@expo/vector-icons/Feather';
import { useEffect, useRef, useState } from 'react';
import {
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  AppState,
  BackHandler,
  Linking,
} from 'react-native';
import { RecoveryScreen, readRecoveryLink, type RecoveryMode } from './recovery-screen';
import { SignupScreen } from './signup-screen';
import { restoreSession, saveSession, revokeSession } from './session';
import { loginClient } from './grpc';
import { revokeMobilePush } from '../notifications/mobile-push';
import { WorkspaceHub } from '../workspace-hub';
import { mobileColors } from '../mobile-styles';
import { BrandMark, KeyboardSafeContainer } from '../../components/discord-ui';

export function LoginScreen() {
  const [signup, setSignup] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [booting, setBooting] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [recovery, setRecovery] = useState<{ mode: RecoveryMode; token?: string }>();
  const [accessToken, setAccessToken] = useState<string>();
  const busy = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const restore = async (initial = false) => {
      if (busy.current && !initial) return;
      busy.current = true;
      if (!initial) setPending(true);
      try {
        const session = await restoreSession();
        if (!mountedRef.current) return;
        if (session?.accessToken) {
          setAccessToken(session.accessToken);
          setError('');
        } else {
          setAccessToken(undefined);
          setError('');
        }
      } catch {
        if (mountedRef.current) {
          setAccessToken(undefined);
          if (!initial) setError('Unable to restore your session. Sign in again.');
        }
      } finally {
        busy.current = false;
        if (mountedRef.current) {
          setPending(false);
          if (initial) setBooting(false);
        }
      }
    };
    void restore(true);
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') void restore(false);
    });
    return () => {
      mountedRef.current = false;
      listener.remove();
    };
  }, []);

  async function submit() {
    if (busy.current) return;
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    busy.current = true;
    setPending(true);
    setError('');
    try {
      const result = await loginClient.login({ email, password });
      const session = await saveSession(result);
      setPassword('');
      if (mountedRef.current) {
        setAccessToken(session.accessToken);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Unable to sign in. Try again.');
      }
    } finally {
      busy.current = false;
      if (mountedRef.current) {
        setPending(false);
        setBooting(false);
      }
    }
  }

  async function signOut() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError('');
    try {
      if (accessToken) await revokeMobilePush(accessToken);
      await revokeSession();
      await clearCircleCache();
      await Promise.all([ExpoImage.clearDiskCache(), ExpoImage.clearMemoryCache()]);
      setAccessToken(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to sign out. Try again.');
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  useEffect(() => {
    const open = (url: string) => {
      const next = readRecoveryLink(url);
      if (next) setRecovery(next);
    };
    let mounted = true;
    void Linking.getInitialURL().then(url => {
      if (mounted && url) open(url);
    }).catch(() => undefined);
    const subscription = Linking.addEventListener('url', ({ url }) => open(url));
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!recovery && !signup) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (recovery) setRecovery(undefined);
      else setSignup(false);
      return true;
    });
    return () => subscription.remove();
  }, [recovery, signup]);

  if (booting) {
    return (
      <SafeAreaView style={styles.splash}>
        <BrandMark size={118} color={mobileColors.ink} animated />
        <Text style={styles.splashTitle}>CircleUp</Text>
        <Text style={styles.splashStatus}>Checking session…</Text>
      </SafeAreaView>
    );
  }

  if (recovery) {
    return (
      <SafeAreaView style={styles.safe}>
        <RecoveryScreen key={recovery.token || recovery.mode} mode={recovery.mode}
          initialEmail={email} initialToken={recovery.token} onBack={() => setRecovery(undefined)} />
      </SafeAreaView>
    );
  }

  if (accessToken) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: mobileColors.rail }}>
        <KeyboardSafeContainer backgroundColor={mobileColors.rail}>
          {!!error && (
            <View style={styles.topAlert}>
              <Text accessibilityRole="alert" style={styles.errorText}>
                {error}
              </Text>
            </View>
          )}
          <WorkspaceHub
            accessToken={accessToken}
            pending={pending}
            onSignOut={() => void signOut()}
          />
        </KeyboardSafeContainer>
      </SafeAreaView>
    );
  }

  if (signup) {
    return (
      <SafeAreaView style={styles.safe}>
        <Pressable
          accessibilityRole="button"
          style={styles.backRow}
          onPress={() => setSignup(false)}
        >
          <Feather name="arrow-left" size={18} color={mobileColors.link} />
          <Text style={styles.backText}>Back to sign in</Text>
        </Pressable>
        <SignupScreen onVerify={address => {
          setEmail(address);
          setSignup(false);
          setRecovery({ mode: 'verify-email' });
        }} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardSafeContainer backgroundColor={mobileColors.rail}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={styles.panel}>
            <View style={styles.brandRow}>
              <View style={styles.brandMarkWrap}>
                <BrandMark size={30} color="#FFFFFF" />
              </View>
              <Text style={styles.brand}>CircleUp</Text>
            </View>

            <Text accessibilityRole="header" style={styles.title}>
              Welcome back
            </Text>

            <Text style={styles.label}>EMAIL</Text>
            <TextInput
              accessibilityLabel="Email address"
              style={styles.input}
              autoComplete="email"
              keyboardType="email-address"
              autoCapitalize="none"
              placeholder="you@example.com"
              placeholderTextColor={mobileColors.secondary}
              maxLength={254}
              value={email}
              onChangeText={setEmail}
            />

            <Text style={styles.label}>PASSWORD</Text>
            <TextInput
              accessibilityLabel="Password"
              style={styles.input}
              autoComplete="current-password"
              secureTextEntry
              placeholder="Enter your password"
              placeholderTextColor={mobileColors.secondary}
              maxLength={256}
              value={password}
              onChangeText={setPassword}
            />

            <View style={styles.recoveryLinks}>
              <Pressable accessibilityRole="button" disabled={pending}
                onPress={() => setRecovery({ mode: 'reset-password' })} style={styles.recoveryLink}>
                <Text style={styles.linkText}>Forgot password?</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={pending}
                onPress={() => setRecovery({ mode: 'verify-email' })} style={styles.recoveryLink}>
                <Text style={styles.linkText}>Verify email</Text>
              </Pressable>
            </View>

            {!!error && (
              <View style={styles.errorBox}>
                <Text
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  style={styles.errorText}
                >
                  {error}
                </Text>
              </View>
            )}

            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: pending, busy: pending }}
              disabled={pending}
              onPress={submit}
              style={({ pressed }) => [
                styles.button,
                pending && { opacity: 0.6 },
                pressed && !pending && { opacity: 0.85 },
              ]}
            >
              <Text style={styles.buttonText}>{pending ? 'Signing in…' : 'Sign in'}</Text>
            </Pressable>

            <View style={styles.signupFooter}>
              <Text style={styles.footerHint}>Need an account?</Text>
              <Pressable accessibilityRole="button" onPress={() => setSignup(true)}>
                <Text style={styles.linkText}>Create account</Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      </KeyboardSafeContainer>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: mobileColors.rail },
  splash: {
    flex: 1,
    backgroundColor: mobileColors.rail,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 14,
  },
  splashTitle: {
    color: mobileColors.ink,
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: 0.3,
    marginTop: 6,
  },
  splashStatus: {
    color: mobileColors.secondary,
    fontSize: 13,
    fontWeight: '500',
  },
  content: { flexGrow: 1, justifyContent: 'center', padding: 20 },
  topAlert: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: mobileColors.dangerSurface,
  },
  backRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 14,
  },
  backText: { color: mobileColors.link, fontSize: 15, fontWeight: '600' },
  panel: {
    alignSelf: 'center',
    width: '100%',
    maxWidth: 440,
    padding: 24,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: mobileColors.divider,
    backgroundColor: mobileColors.surface,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 18,
  },
  brandMarkWrap: {
    width: 42,
    height: 42,
    borderRadius: 12,
    backgroundColor: mobileColors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brand: { color: mobileColors.ink, fontSize: 20, fontWeight: '700' },
  title: { color: mobileColors.ink, fontSize: 26, fontWeight: '700', marginBottom: 20 },
  label: {
    color: mobileColors.body,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.7,
    marginBottom: 6,
  },
  input: {
    borderWidth: 1,
    borderColor: mobileColors.divider,
    borderRadius: 10,
    minHeight: 48,
    paddingHorizontal: 14,
    fontSize: 15,
    color: mobileColors.ink,
    backgroundColor: mobileColors.input,
    marginBottom: 14,
  },
  recoveryLinks: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', marginTop: -8, marginBottom: 8 },
  recoveryLink: { minHeight: 44, justifyContent: 'center' },
  linkText: { color: mobileColors.link, fontSize: 13, fontWeight: '600' },
  errorBox: {
    padding: 10,
    borderRadius: 8,
    backgroundColor: mobileColors.dangerSurface,
    borderWidth: 1,
    borderColor: 'rgba(218, 55, 60, 0.5)',
    marginBottom: 14,
  },
  errorText: { color: mobileColors.danger, fontSize: 13 },
  button: {
    backgroundColor: mobileColors.primary,
    borderRadius: 10,
    minHeight: 48,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 12,
  },
  buttonText: { fontSize: 15, fontWeight: '700', color: '#FFFFFF' },
  signupFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 18,
  },
  footerHint: { color: mobileColors.secondary, fontSize: 13 },
});
