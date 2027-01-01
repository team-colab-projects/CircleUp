import { useCallback, useEffect, useState } from 'react';
import { RsvpResponse, type EventItem } from '@circleup/generated/web/events/v1/events_pb';
import { local, time } from './api';
import { useCachedValue } from './cache';
import { eventsKey } from './prefetch';
import type { ListEventsResponse } from '@circleup/generated/web/events/v1/events_pb';
import { useCircle, useAction } from './ui';

type Event = Omit<EventItem, '$typeName' | 'startsAt' | 'endsAt'> & {
  startsAt?: { seconds: bigint };
  endsAt?: { seconds: bigint };
};
type Filter = 'Upcoming' | 'Past' | 'Cancelled';
type Draft = { id?: string; title: string; description: string; location: string; start: string; end: string };
const filters: Filter[] = ['Upcoming', 'Past', 'Cancelled'];
const responses = [
  { label: 'Going', value: RsvpResponse.GOING },
  { label: 'Maybe', value: RsvpResponse.MAYBE },
  { label: 'Can’t go', value: RsvpResponse.DECLINED },
];

function dateMs(value?: { seconds: bigint }) {
  return value ? Number(value.seconds) * 1000 : 0;
}

function dateRange(start: Date, end: Date) {
  const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const endDate = start.toDateString() === end.toDateString() ? '' : date.format(end) + ', ';
  return date.format(start) + ' · ' + clock.format(start) + ' – ' + endDate + clock.format(end);
}

function draftFor(event?: Event): Draft {
  const nextHour = Date.now() + 3600000;
  return {
    id: event?.eventId,
    title: event?.title ?? '',
    description: event?.description ?? '',
    location: event?.location ?? '',
    start: local(dateMs(event?.startsAt) || nextHour),
    end: local(dateMs(event?.endsAt) || nextHour + 3600000),
  };
}

export function Events({ active = true }: { active?: boolean }) {
  const { ui, api, group, demo, pollEvent, clearPollEvent, onEventCall } = useCircle();
  const { Label, Box, Button, Field, DateBadge } = ui;
  const { run, pending, status } = useAction(ui);
  const key = eventsKey(group.groupId);
  const { value: cached, cache } = useCachedValue<ListEventsResponse>(key);
  const [filter, setFilter] = useState<Filter>('Upcoming');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [items, setItems] = useState<Event[]>(() => {
    if (!demo) return cached?.events ?? [];
    const event = draftFor();
    return [{
      eventId: 'demo', title: 'Breakfast before the drive', description: 'Meet at the main entrance.',
      location: 'Coimbatore Junction', startsAt: time(event.start), endsAt: time(event.end),
      status: 'SCHEDULED', myRsvp: RsvpResponse.UNSPECIFIED, goingCount: 0, maybeCount: 0, canManage: true,
    }];
  });
  const [cursor, setCursor] = useState(cached?.cursor ?? '');
  const [loaded, setLoaded] = useState(demo || Boolean(cached));
  const [loading, setLoading] = useState(!demo && !cached);
  const [loadError, setLoadError] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [placesOpen, setPlacesOpen] = useState(false);
  const [latitude, setLatitude] = useState('');
  const [longitude, setLongitude] = useState('');
  const [places, setPlaces] = useState<string[]>([]);

  const load = useCallback(async (page = '', signal?: AbortSignal) => {
    if (demo) return;
    setLoading(true);
    setLoadError(false);
    try {
      // Keep the shared cached query un-aborted so StrictMode remounts and GroupPrefetch
      // deduplication never reject another subscriber's in-flight request with AbortError.
      const data = !page && cache
        ? await cache.fetch(key, () => api.events.listEvents({ groupId: group.groupId, cursor: '' }, api.read))
        : await api.events.listEvents({ groupId: group.groupId, cursor: page }, { ...api.read, signal });
      if (signal?.aborted) return;
      setItems(previous => {
        const merged = new Map((page ? previous : []).map(event => [event.eventId, event]));
        for (const event of data.events) merged.set(event.eventId, event);
        return [...merged.values()];
      });
      setCursor(data.cursor);
      setLoaded(true);
      setNow(Date.now());
    } catch {
      if (!signal?.aborted) setLoadError(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [api, demo, group.groupId, cache, key]);

  useEffect(() => {
    if (cached) { setItems(cached.events); setCursor(cached.cursor); setLoaded(true); }
  }, [cached]);
  useEffect(() => {
    const controller = new AbortController();
    void load('', controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [active]);

  useEffect(() => {
    if (pollEvent) setDraft({ ...draftFor(), title: pollEvent.title });
  }, [pollEvent]);

  function begin(event?: Event) {
    setDraft(draftFor(event));
    setPlacesOpen(false);
    setPlaces([]);
    setLatitude('');
    setLongitude('');
  }

  function closeForm() {
    setDraft(null);
    if (pollEvent) clearPollEvent();
  }

  async function save() {
    if (!draft) return;
    const title = draft.title.trim();
    if (!title || title.length > 200) throw new Error('Enter an event title of 200 characters or fewer.');
    const startsAt = time(draft.start);
    const endsAt = time(draft.end);
    if (endsAt.seconds <= startsAt.seconds) throw new Error('End time must be after the start time.');
    const details = { title, startsAt, endsAt, location: draft.location.trim(), description: draft.description.trim() };

    if (demo) {
      const eventId = draft.id || String(Date.now());
      setItems(previous => [...previous.filter(event => event.eventId !== eventId), {
        ...details, eventId, status: 'SCHEDULED', myRsvp: RsvpResponse.UNSPECIFIED,
        goingCount: 0, maybeCount: 0, canManage: true,
      }]);
    } else if (draft.id) {
      const data = { ...details, eventId: draft.id };
      await api.write('edit', data, options => api.events.editEvent(data, options));
    } else if (pollEvent) {
      const data = { groupId: group.groupId, pollId: pollEvent.id, startsAt, endsAt };
      await api.write('winner', data, options => api.events.createFromPoll(data, options));
    } else {
      const data = { groupId: group.groupId, ...details };
      await api.write('create', data, options => api.events.createEvent(data, options));
    }
    closeForm();
    setFilter(dateMs(endsAt) <= Date.now() ? 'Past' : 'Upcoming');
    await load();
    return draft.id ? 'Event updated.' : 'Event saved.';
  }

  async function respond(event: Event, value: RsvpResponse) {
    const data = { eventId: event.eventId, response: value };
    if (!demo) await api.write('rsvp', data, options => api.events.setRSVP(data, options));
    setItems(previous => previous.map(item => item.eventId === event.eventId ? {
      ...item,
      myRsvp: value,
      goingCount: Math.max(0, item.goingCount - Number(item.myRsvp === RsvpResponse.GOING) + Number(value === RsvpResponse.GOING)),
      maybeCount: Math.max(0, item.maybeCount - Number(item.myRsvp === RsvpResponse.MAYBE) + Number(value === RsvpResponse.MAYBE)),
    } : item));
    return 'RSVP saved.';
  }

  async function cancel(event: Event) {
    if (!(await ui.confirm('Cancel ' + event.title + ' for everyone?'))) return;
    const data = { eventId: event.eventId };
    if (!demo) await api.write('cancel', data, options => api.events.cancelEvent(data, options));
    setItems(previous => previous.map(item => item.eventId === event.eventId ? { ...item, status: 'CANCELLED' } : item));
    return 'Event cancelled.';
  }

  const visible = items.filter(event => {
    if (event.status === 'CANCELLED') return filter === 'Cancelled';
    return dateMs(event.endsAt) <= now ? filter === 'Past' : filter === 'Upcoming';
  }).sort((a, b) => (dateMs(a.startsAt) - dateMs(b.startsAt)) * (filter === 'Upcoming' ? 1 : -1));

  return (
    <>
      <Box kind="between">
        <Box kind="body">
          <Label kind="title">Events</Label>
          <Label kind="muted">{group.name}</Label>
        </Box>
        {!draft && <Box kind="row">
          {!demo && <Button label="Refresh" disabled={loading || pending} on={() => void load()} />}
          <Button primary label="New event" disabled={pending} on={() => begin()} />
        </Box>}
      </Box>
      {status}
      {draft ? (
        <Box kind="eventCard">
          <Label kind="heading">{draft.id ? 'Edit event' : pollEvent ? 'Schedule poll winner' : 'New event'}</Label>
          {pollEvent ? <Label kind="heading">{pollEvent.title}</Label> : (
            <>
              <Field name="Event name" value={draft.title} set={title => setDraft({ ...draft, title })} />
              <Field name="Meeting place (optional)" value={draft.location} set={location => setDraft({ ...draft, location })} />
              <Field name="Details (optional)" value={draft.description} set={description => setDraft({ ...draft, description })} />
              {!demo && <Button label={placesOpen ? 'Hide nearby search' : 'Find a meeting place'} on={() => setPlacesOpen(!placesOpen)} />}
              {placesOpen && (
                <Box kind="card">
                  <Box kind="row">
                    <Field name="Latitude" value={latitude} set={setLatitude} />
                    <Field name="Longitude" value={longitude} set={setLongitude} />
                  </Box>
                  <Button label="Search within 5 km" disabled={pending} on={() => run(async () => {
                    if (!latitude.trim() || !longitude.trim() || !(Math.abs(+latitude) <= 90 && Math.abs(+longitude) <= 180)) {
                      throw new Error('Enter valid latitude and longitude.');
                    }
                    const result = await api.places.nearby({ latitude: +latitude, longitude: +longitude, radiusMeters: 5000 }, api.read);
                    setPlaces(result.places.map(place => place.name + ', ' + place.address));
                    if (!result.places.length) return 'No places found nearby.';
                  })} />
                  {places.map(place => <Button key={place} label={place} on={() => {
                    setDraft({ ...draft, location: place });
                    setPlacesOpen(false);
                  }} />)}
                </Box>
              )}
            </>
          )}
          <Label kind="muted">Times are shown in your local time zone.</Label>
          <Box kind="row">
            <Field name="Starts" type="date" value={draft.start} set={start => {
              const startMs = Date.parse(start);
              const duration = Date.parse(draft.end) - Date.parse(draft.start);
              const end = Number.isFinite(startMs) && start >= draft.end ? local(startMs + Math.max(duration || 0, 3600000)) : draft.end;
              setDraft({ ...draft, start, end });
            }} />
            <Field name="Ends" type="date" value={draft.end} set={end => setDraft({ ...draft, end })} />
          </Box>
          <Box kind="eventFooter">
            <Button primary label={draft.id ? 'Save changes' : 'Create event'} disabled={pending} on={() => run(save)} />
            <Button label="Discard" disabled={pending} on={closeForm} />
          </Box>
        </Box>
      ) : (
        <>
          <Box kind="eventFilters">
            {filters.map(value => <Button key={value} label={value} selected={filter === value} on={() => setFilter(value)} />)}
          </Box>
          {loading && <Label kind="muted">{loaded ? 'Refreshing events…' : 'Loading events…'}</Label>}
          {loadError && <Box kind="row">
            <Label kind="error">Couldn’t load events.</Label>
            <Button label="Try again" on={() => void load(cursor && loaded ? cursor : '')} />
          </Box>}
          {loaded && !loadError && !visible.length && (
            <Box kind="eventCard">
              <Label kind="heading">No {filter.toLowerCase()} events{cursor ? ' on this page' : ''}</Label>
              {filter === 'Upcoming' && !cursor && <Label kind="muted">Create an event to share a time and meeting place with your group.</Label>}
            </Box>
          )}
          <Box kind="grid">
            {visible.map(event => {
              const start = new Date(dateMs(event.startsAt));
              const end = new Date(dateMs(event.endsAt));
              const active = filter === 'Upcoming';
              const statusText = active ? (start.getTime() <= now ? 'Happening now' : 'Scheduled') : (filter === 'Past' ? 'Ended' : 'Cancelled');
              const response = responses.find(option => option.value === event.myRsvp);
              return (
                <Box kind="eventCard" key={event.eventId}>
                  <Box kind="entry">
                    <DateBadge day={String(start.getDate())} month={start.toLocaleString(undefined, { month: 'short' }).toUpperCase()} />
                    <Box kind="body">
                      <Label kind={statusText === 'Happening now' ? 'good' : 'muted'}>{statusText}</Label>
                      <Label kind="heading">{event.title}</Label>
                      <Label>{dateRange(start, end)}</Label>
                    </Box>
                  </Box>
                  {!!event.location && <Label>Meet at {event.location}</Label>}
                  {!!event.description && <Label kind="muted">{event.description}</Label>}
                  {filter !== 'Cancelled' && (
                    <Label kind="muted">{event.goingCount} going · {event.maybeCount} maybe{response ? ' · You: ' + response.label : ''}</Label>
                  )}
                  {active && (
                    <Box kind="eventFooter">
                      <Label>Your RSVP</Label>
                      {responses.map(({ label, value }) => <Button key={value} label={label}
                        selected={event.myRsvp === value} disabled={pending || loading}
                        on={() => run(() => respond(event, value))} />)}
                    </Box>
                  )}
                  {active && event.canManage && (
                    <Box kind="row">
                      {onEventCall && !demo && <Button label="Start group call" disabled={pending} on={() => run(async () => {
                        const data = { eventId: event.eventId };
                        const result = await api.write('call', data, options => api.events.startEventCall(data, options));
                        onEventCall(result.callId);
                      })} />}
                      <Button label="Edit event" disabled={pending} on={() => begin(event)} />
                      <Button danger label="Cancel event" disabled={pending} on={() => run(() => cancel(event))} />
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
          {!!cursor && <Button label="Load more events" disabled={loading || pending} on={() => void load(cursor)} />}
        </>
      )}
    </>
  );
}
