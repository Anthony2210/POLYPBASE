import type {
  TrendEvent,
  TrendLocation,
  TrendTemperature,
} from '../components/BiologicalTrendChart';

const DAY_MS = 86_400_000;
type Span = { start: number; end: number };
type Coverage = Span & { point: TrendTemperature };

function dayStart(day: string) {
  return Date.parse(`${day.slice(0, 10)}T00:00:00Z`);
}

function instant(value: string) {
  return value.length === 10 ? dayStart(value) : Date.parse(value);
}

function overlap(a: Span, b: Span): Span {
  return { start: Math.max(a.start, b.start), end: Math.min(a.end, b.end) };
}

function dailyOccupancies(
  locations: readonly TrendLocation[],
  events: readonly TrendEvent[],
) {
  const moves = new Set(
    events
      .filter((event) => event.kind === 'movement' && event.instant != null)
      .map((event) => instant(event.instant ?? event.date)),
  );
  const ordered = [...locations].sort(
    (a, b) => instant(a.startsAt) - instant(b.startsAt),
  );
  const byZone = new Map<number, Span[]>();
  ordered.forEach((location, index) => {
    if (location.zoneId == null) return;
    const start = instant(location.startsAt);
    const next = ordered[index + 1];
    const nextStart = next ? instant(next.startsAt) : Infinity;
    const end = Math.min(
      location.endsAt
        ? instant(location.endsAt)
        : location.endDateUnknown
          ? (Math.floor(start / DAY_MS) + 1) * DAY_MS
          : Infinity,
      moves.has(nextStart) ? nextStart : Infinity,
    );
    const spans = byZone.get(location.zoneId) ?? [];
    spans.push({ start, end });
    byZone.set(location.zoneId, spans);
  });
  return byZone;
}

function priority(point: TrendTemperature) {
  if (!point.week) return 2;
  return point.source_kind === 'zone_setpoint' ? 0 : 1;
}

// Resolve the coverage union before positioning any anchors. These intervals
// are drawing instructions, not new readings or inferred observation times.
export function resolveTemperatureGeometry(
  points: readonly TrendTemperature[],
  locations: readonly TrendLocation[],
  events: readonly TrendEvent[],
  startDate: string,
  endDate: string,
) {
  const hasWeekly = points.some((point) => point.week);
  const hasKnownWeek = points.some(
    (point) =>
      point.source_kind === 'historical_weekly' ||
      point.source_kind === 'zone_setpoint',
  );
  const hasOwnedHistoricalStep = events.some(
    (event) => event.temperatureStep != null,
  );
  const hasKnownDaily = points.some(
    (point) => point.computed_from_probes != null,
  );
  const hasExactMove = events.some(
    (event) => event.kind === 'movement' && event.instant != null,
  );
  // Consumers without occupancy bounds or source metadata retain the original
  // anchor-based projection, including explicitly accepted historical steps.
  if (
    !points.some((point) => point.display_starts_at || point.display_ends_at) &&
    !(hasKnownDaily && (hasWeekly || hasExactMove)) &&
    !(hasKnownWeek && !hasOwnedHistoricalStep)
  )
    return null;

  const window = {
    start: dayStart(startDate),
    end: dayStart(endDate) + DAY_MS,
  };
  const occupancies = dailyOccupancies(locations, events);
  const dailyIntervals = (point: TrendTemperature, day: Span) => {
    const attributable = occupancies
      .get(point.zone_id ?? -1)
      ?.filter((stay) => stay.start < day.end && stay.end >= day.start);
    // The daily endpoint already checks attribution, including retired identities
    // whose occupancy might not be in the chart's location bands. But if a known
    // stay ends at midnight, the API's inclusive end day has no display duration.
    return attributable?.length
      ? attributable.map((stay) => overlap(day, stay))
      : [day];
  };
  const changes = new Map<
    number,
    { opening: Coverage[]; closing: Coverage[]; gap: number }
  >();
  const at = (time: number) => {
    let entry = changes.get(time);
    if (!entry) {
      entry = { opening: [], closing: [], gap: 0 };
      changes.set(time, entry);
    }
    return entry;
  };
  const reactivations = events
    .filter((event) => event.kind === 'reactivation')
    .map((event) => instant(event.instant ?? event.date))
    .sort((a, b) => a - b);
  for (const event of events) {
    if (event.kind !== 'deactivation') continue;
    const start = instant(event.instant ?? event.date);
    const gap = overlap(window, {
      start,
      end: reactivations.find((time) => time >= start) ?? Infinity,
    });
    if (gap.start < gap.end) {
      at(gap.start).gap += 1;
      at(gap.end).gap -= 1;
    }
  }
  for (const point of points) {
    const period = {
      start: point.display_starts_at
        ? instant(point.display_starts_at)
        : dayStart(point.week?.start ?? point.date),
      end: point.display_ends_at
        ? instant(point.display_ends_at)
        : dayStart(point.week?.end ?? point.date) + DAY_MS,
    };
    for (const interval of point.week
      ? [period]
      : dailyIntervals(point, period)) {
      const span = overlap(interval, window);
      if (!(span.start < span.end)) continue;
      const coverage = { ...span, point };
      at(span.start).opening.push(coverage);
      at(span.end).closing.push(coverage);
    }
  }

  const boundaries = [...changes.keys()].sort((a, b) => a - b);
  const active = new Set<Coverage>();
  const spans: Coverage[] = [];
  const ambiguous = new Map<TrendTemperature, Span>();
  let gaps = 0;
  boundaries.forEach((start, index) => {
    const entry = at(start);
    for (const item of entry.closing) active.delete(item);
    for (const item of entry.opening) active.add(item);
    gaps += entry.gap;
    const end = boundaries[index + 1];
    if (end == null || gaps > 0 || !active.size) return;
    let best = -1;
    const candidates = new Set<TrendTemperature>();
    for (const { point } of active) {
      const rank = priority(point);
      if (rank < best) continue;
      if (rank > best) candidates.clear();
      best = rank;
      candidates.add(point);
    }
    if (candidates.size > 1) {
      // Do not choose an ordering for conflicting actual observations. Keep
      // their controls but leave the curve disconnected across the conflict.
      for (const point of candidates) ambiguous.set(point, { start, end });
      return;
    }
    for (const point of candidates) {
      const previous = spans[spans.length - 1];
      if (previous?.point === point && previous.end === start)
        previous.end = end;
      else spans.push({ start, end, point });
    }
  });

  const anchors = new Map<TrendTemperature, number>();
  for (const span of spans) {
    const nominal = dayStart(span.point.date);
    if (nominal >= span.start && nominal < span.end)
      anchors.set(span.point, nominal);
    else if (!anchors.has(span.point))
      anchors.set(
        span.point,
        span.point.week ? (span.start + span.end) / 2 : span.start,
      );
  }
  for (const [point, span] of ambiguous) {
    if (!anchors.has(point)) anchors.set(point, (span.start + span.end) / 2);
  }
  const connections = spans.flatMap((span, index) => {
    const next = spans[index + 1];
    if (!next || span.end !== next.start) return [];
    return [{ from: span.point, to: next.point }];
  });
  const connected = new Set(connections.flatMap(({ from, to }) => [from, to]));
  for (const { point } of spans) {
    if (point.week || point.computed_from_probes === false)
      connected.add(point);
  }
  return { spans, anchors, connected, connections };
}

export function temperatureSpanPath(
  spans: readonly Coverage[],
  x: (time: number) => number,
  y: (temperature: number) => number,
) {
  return spans
    .map(({ start, end, point }, index) => {
      const level = y(point.average_temperature_c);
      const previous = spans[index - 1];
      const touchesPrevious = previous?.end === start;
      const touchesNext = spans[index + 1]?.start === end;
      const hold =
        point.week || point.computed_from_probes === false || touchesNext;
      if (!hold && !touchesPrevious) return '';
      let lead = '';
      if (!touchesPrevious) lead = `M${x(start)},${level}`;
      else if (
        previous.point.average_temperature_c !== point.average_temperature_c
      )
        lead = `V${level}`;
      return hold ? `${lead}H${x(end)}` : lead;
    })
    .join('');
}
