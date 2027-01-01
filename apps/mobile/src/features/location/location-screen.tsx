import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import * as Location from 'expo-location';
import { ConnectError } from '@connectrpc/connect';
import type { MapPin, SharingSession, VisibleLocation } from '@circleup/generated/web/location/v1/location_pb';
import { locationClient } from '../auth/grpc';
import {
  getBackgroundLocationAvailability,
  startNativeBackgroundTracking,
  stopNativeBackgroundTracking,
} from './background-location';
import { OsmTileMap, type OsmTileFocusTarget, type OsmTileMarker } from './osm-tile-map';
import { mobileColors, sharedStyles as styles } from '../mobile-styles';

const DURATION_OPTIONS = [
  { label: '15m', seconds: 900 },
  { label: '1h', seconds: 3600 },
  { label: '4h', seconds: 14_400 },
  { label: '8h', seconds: 28_800 },
];

function toTimestamp(ms: number): { seconds: bigint; nanos: number } {
  return {
    seconds: BigInt(Math.floor(ms / 1000)),
    nanos: (ms % 1000) * 1_000_000,
  };
}

function makeInitials(value: string): string {
  const cleaned = value.trim();
  if (!cleaned) return '??';
  const parts = cleaned.split(/\s+/);
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function LocationScreen({
  accessToken,
  groupId,
  groupName,
  featureEnabled = true,
  onMapTouch,
  maxSharingSeconds = 86_400,
}: {
  accessToken: string;
  groupId: string;
  groupName: string;
  featureEnabled?: boolean;
  onMapTouch: (active: boolean) => void;
  maxSharingSeconds?: number;
}) {
  const [locations, setLocations] = useState<VisibleLocation[]>([]);
  const [pins, setPins] = useState<MapPin[]>([]);
  const [activeSession, setActiveSession] = useState<SharingSession>();
  const [durationSeconds, setDurationSeconds] = useState(3600);
  const [pinLat, setPinLat] = useState('');
  const [pinLng, setPinLng] = useState('');
  const [locating, setLocating] = useState(false);
  const [gpsError, setGpsError] = useState('');
  const gpsRequest = useRef(0);
  const activeSessionId = activeSession?.sessionId;
  const [fitAllSignal, setFitAllSignal] = useState(0);
  const [focusTarget, setFocusTarget] = useState<OsmTileFocusTarget>();
  const [bgNote, setBgNote] = useState(() => getBackgroundLocationAvailability().note);
  const [pending, setPending] = useState(false);
  const canDrop = Boolean(groupId && featureEnabled && !pending && !locating && pinLat.trim() && pinLng.trim());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lastWatchPushRef = useRef(0);

  const authHeaders = { Authorization: `Bearer ${accessToken}` };

  const loadState = useCallback(async () => {
    if (!groupId) return;
    try {
      const headers = { Authorization: `Bearer ${accessToken}` };
      const [visible, active] = await Promise.all([
        locationClient.listVisibleLocations({ groupId, includePins: true }, { headers }),
        locationClient.getActiveSharingSession({ groupId }, { headers }),
      ]);
      setLocations(visible.locations);
      setPins(visible.pins);
      setActiveSession(active.session);
      setError('');
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage);
    }
  }, [accessToken, groupId]);

  useEffect(() => {
    void loadState();
    const timer = setInterval(() => void loadState(), 15_000);
    return () => clearInterval(timer);
  }, [loadState]);

  // Foreground GPS watch via expo-location while sharing is active.
  useEffect(() => {
    if (!activeSessionId) return;
    let cancelled = false;
    let subscription: Location.LocationSubscription | undefined;

    void (async () => {
      try {
        const perm = await Location.requestForegroundPermissionsAsync();
        if (perm.status !== 'granted' || cancelled) return;
        const headers = { Authorization: `Bearer ${accessToken}` };
        const sessionId = activeSessionId;
        subscription = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.Balanced,
            timeInterval: 10_000,
            distanceInterval: 20,
          },
          position => {
            if (cancelled) return;
            const now = Date.now();
            if (now - lastWatchPushRef.current < 8_000) return;
            lastWatchPushRef.current = now;
            void locationClient
              .updateLocation(
                {
                  sessionId,
                  latitude: position.coords.latitude,
                  longitude: position.coords.longitude,
                },
                { headers },
              )
              .then(() => loadState())
              .catch(() => {
                // Keep manual fallback available if an update tick fails.
              });
          },
        );
        if (cancelled) subscription.remove();
      } catch {
        // Permission denied or GPS unavailable; manual coordinate entry remains usable.
      }
    })();

    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [accessToken, activeSessionId, loadState]);

  // A private draft only. Dropping the pin is a separate, explicit action.
  const locatePin = useCallback(async (automatic: boolean) => {
    const request = ++gpsRequest.current;
    setLocating(true);
    setGpsError('');
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (request !== gpsRequest.current) return;
      if (!permission.granted) {
        setGpsError('Location permission denied. Enter coordinates manually or enable location in Settings.');
        return;
      }
      const { coords } = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      if (request !== gpsRequest.current) return;
      setPinLat(coords.latitude.toFixed(6));
      setPinLng(coords.longitude.toFixed(6));
      setFocusTarget({ latitude: coords.latitude, longitude: coords.longitude, automatic });
    } catch {
      if (request === gpsRequest.current) setGpsError('Location unavailable. Retry GPS or enter coordinates manually.');
    } finally {
      if (request === gpsRequest.current) setLocating(false);
    }
  }, []);

  useEffect(() => {
    if (groupId && featureEnabled) void locatePin(true);
    return () => { gpsRequest.current++; };
  }, [groupId, featureEnabled, locatePin]);

  function editPin(setValue: (value: string) => void, value: string) {
    gpsRequest.current++;
    setLocating(false);
    setGpsError('');
    setValue(value);
  }

  async function sendGpsUpdate() {
    setError('');
    try {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') {
        setError('Location permission denied. Enter coordinates manually below.');
        return;
      }
      const position = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      const lat = position.coords.latitude;
      const lng = position.coords.longitude;
      if (activeSession) {
        await locationClient.updateLocation(
          { sessionId: activeSession.sessionId, latitude: lat, longitude: lng },
          { headers: authHeaders },
        );
        setNotice('Live GPS position updated.');
        await loadState();
      }
    } catch {
      setError('Unable to read device GPS. Enter coordinates manually below.');
    }
  }

  async function handleStartSharing() {
    if (!groupId || pending || !featureEnabled) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const capped = Math.min(durationSeconds, maxSharingSeconds);
      const expiresMs = Date.now() + capped * 1000;
      const started = await locationClient.startSharing(
        { groupId, expiresAt: toTimestamp(expiresMs) },
        { headers: authHeaders },
      );
      if (started.sessionId) {
        const bg = await startNativeBackgroundTracking({
          sessionId: started.sessionId,
          groupId,
          intervalMs: 15_000,
          notificationTitle: 'CircleUp location sharing active',
          notificationBody: `Sharing live location with ${groupName || 'your group'}.`,
          expiresAtIso: new Date(expiresMs).toISOString(),
        });
        setBgNote(bg.note);
      }
      setNotice('Live location sharing started.');
      await loadState();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage);
    } finally {
      setPending(false);
    }
  }

  async function handleStopSharing() {
    if (!activeSession || pending) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      await locationClient.stopSharing({ sessionId: activeSession.sessionId }, { headers: authHeaders });
      const bg = await stopNativeBackgroundTracking();
      setBgNote(bg.note);
      setActiveSession(undefined);
      setNotice('Location sharing stopped.');
      await loadState();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage);
    } finally {
      setPending(false);
    }
  }

  async function handleCreatePin() {
    if (!groupId || pending || !featureEnabled) return;
    const latitude = Number(pinLat);
    const longitude = Number(pinLng);
    if (!canDrop || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      setError('Enter valid coordinates or use GPS.');
      return;
    }
    setPending(true);
    setError('');
    setNotice('');
    try {
      await locationClient.createMapPin(
        {
          groupId,
          label: 'Dropped pin',
          latitude,
          longitude,
          expiresAt: toTimestamp(Date.now() + 3600 * 1000),
        },
        { headers: authHeaders },
      );
      setNotice('Expiring pin dropped.');
      await loadState();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage);
    } finally {
      setPending(false);
    }
  }

  async function handleDeletePin(pinId: string) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await locationClient.deleteMapPin({ pinId }, { headers: authHeaders });
      setNotice('Pin removed.');
      await loadState();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage);
    } finally {
      setPending(false);
    }
  }

  const markers = useMemo<OsmTileMarker[]>(() => {
    const liveMarkers: OsmTileMarker[] = locations.map(loc => ({
      id: `loc:${loc.sessionId}`,
      label: `Member ${loc.userId.slice(0, 6)}`,
      subtitle: loc.stale ? 'Signal stale' : 'Actively sharing',
      latitude: loc.latitude,
      longitude: loc.longitude,
      kind: loc.stale ? 'stale' : 'live',
      initials: makeInitials(loc.userId),
    }));
    const pinMarkers: OsmTileMarker[] = pins.map(pin => ({
      id: `pin:${pin.pinId}`,
      label: pin.label,
      subtitle: 'One-time pin',
      latitude: pin.latitude,
      longitude: pin.longitude,
      kind: 'pin',
      initials: makeInitials(pin.label),
    }));
    return [...liveMarkers, ...pinMarkers];
  }, [locations, pins]);

  return (
    <View style={styles.scroll}>
      <View style={styles.headerRow}>
        <View>
          <Text accessibilityRole="header" style={styles.title}>Location</Text>
          <Text style={styles.subtitle}>{groupId ? 'Timed sharing and expiring map pins.' : 'Select a group in Groups tab'}</Text>
        </View>
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            style={[styles.secondaryButton, markers.length === 0 && styles.buttonDisabled]}
            disabled={markers.length === 0}
            onPress={() => setFitAllSignal(v => v + 1)}
          >
            <Text style={styles.secondaryButtonText}>Fit all</Text>
          </Pressable>
        </View>
      </View>

      {!featureEnabled ? (
        <View style={styles.policyBanner}>
          <Text style={styles.value}>Location sharing is currently disabled by administrator policy.</Text>
        </View>
      ) : null}
      {error ? <View style={styles.errorBox}><Text accessibilityRole="alert" style={styles.errorText}>{error}</Text></View> : null}
      {notice ? <View style={styles.noticeBox}><Text style={styles.noticeText}>{notice}</Text></View> : null}

      {activeSession ? (
        <View style={styles.noticeBox}>
          <Text style={styles.itemTitle}>Actively sharing location</Text>
          <Text style={styles.itemMeta}>{bgNote}</Text>
          <View style={[styles.row, { marginTop: 8 }]}>
            <Pressable
              accessibilityRole="button"
              style={[styles.secondaryButton, { flex: 1 }]}
              disabled={pending}
              onPress={() => void sendGpsUpdate()}
            >
              <Text style={styles.secondaryButtonText}>Send GPS update</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              style={[styles.dangerButton, { flex: 1 }]}
              disabled={pending}
              onPress={() => void handleStopSharing()}
            >
              <Text style={styles.dangerButtonText}>Stop sharing</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <Text style={styles.cardTitle}>Group map ({locations.length} live, {pins.length} pins)</Text>
          <View style={[styles.badge, styles.badgeActive]}>
            <Text style={[styles.badgeText, styles.badgeActiveText]}>OpenStreetMap</Text>
          </View>
        </View>
        <OsmTileMap
          onMapTouch={onMapTouch}
          markers={markers}
          fitAllSignal={fitAllSignal}
          focusTarget={focusTarget}
          liveCount={locations.length}
          pinCount={pins.length}
        />
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Share live location</Text>
        <View style={styles.row}>
          {DURATION_OPTIONS.filter(opt => opt.seconds <= maxSharingSeconds).map(opt => (
            <Pressable
              key={opt.seconds}
              accessibilityRole="button"
              style={[styles.secondaryButton, durationSeconds === opt.seconds && styles.listItemActive]}
              onPress={() => setDurationSeconds(opt.seconds)}
            >
              <Text style={styles.secondaryButtonText}>{opt.label}</Text>
            </Pressable>
          ))}
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={pending || !groupId || !featureEnabled || Boolean(activeSession)}
          onPress={() => void handleStartSharing()}
          style={[
            styles.button,
            (pending || !groupId || !featureEnabled || Boolean(activeSession)) && styles.buttonDisabled,
          ]}
        >
          <Text style={styles.buttonText}>Start sharing</Text>
        </Pressable>
        <Text style={styles.itemMeta}>{bgNote}</Text>
      </View>

      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <Text style={styles.cardTitle}>Drop expiring map pin</Text>
          <Pressable accessibilityRole="button" style={styles.secondaryButton} disabled={locating || !featureEnabled || !groupId} onPress={() => void locatePin(false)}>
            <Text style={styles.secondaryButtonText}>{locating ? 'Locating…' : 'Use GPS'}</Text>
          </Pressable>
        </View>
        {gpsError ? <Text accessibilityRole="alert" style={styles.errorText}>{gpsError}</Text> : null}
        <View style={styles.row}>
          <TextInput
            accessibilityLabel="Latitude" placeholder="Latitude"
            style={[styles.input, { flex: 1 }]}
            value={pinLat}
            onChangeText={value => editPin(setPinLat, value)}
            keyboardType="numeric"
          />
          <TextInput
            accessibilityLabel="Longitude"
            style={[styles.input, { flex: 1 }]}
            value={pinLng}
            placeholder="Longitude"
            onChangeText={value => editPin(setPinLng, value)}
            keyboardType="numeric"
          />
        </View>
        <Pressable
          accessibilityRole="button"
          disabled={!canDrop}
          onPress={() => void handleCreatePin()}
          style={[styles.button, !canDrop && styles.buttonDisabled]}
        >
          <Text style={styles.buttonText}>Drop pin (1h)</Text>
        </Pressable>
      </View>

      {locations.length > 0 ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Live members</Text>
          {locations.map(loc => (
            <View key={loc.sessionId} style={styles.listItem}>
              <View style={styles.rowBetween}>
                <View>
                  <Text style={styles.itemTitle}>Member {loc.userId.slice(0, 6)}</Text>
                  <Text style={styles.itemMeta}>
                    {loc.stale ? 'Stale' : 'Live'} · {loc.latitude.toFixed(4)}, {loc.longitude.toFixed(4)}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  style={styles.secondaryButton}
                  onPress={() => setFocusTarget({ id: `loc:${loc.sessionId}`, nonce: Date.now() })}
                >
                  <Text style={styles.secondaryButtonText}>Focus</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Active pins</Text>
        {pins.length === 0 ? (
          <Text style={styles.empty}>No active pins in this group.</Text>
        ) : (
          pins.map(pin => (
            <View key={pin.pinId} style={styles.listItem}>
              <View style={styles.rowBetween}>
                <View>
                  <Text style={styles.itemTitle}>{pin.label}</Text>
                  <Text style={styles.itemMeta}>{pin.latitude.toFixed(4)}, {pin.longitude.toFixed(4)}</Text>
                </View>
                <View style={styles.row}>
                  <Pressable
                    accessibilityRole="button"
                    style={styles.secondaryButton}
                    onPress={() => setFocusTarget({ id: `pin:${pin.pinId}`, nonce: Date.now() })}
                  >
                    <Text style={styles.secondaryButtonText}>Focus</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" style={styles.dangerButton} onPress={() => void handleDeletePin(pin.pinId)}>
                    <Text style={styles.dangerButtonText}>Delete</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ))
        )}
      </View>
    </View>
  );
}
