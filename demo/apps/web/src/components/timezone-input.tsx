'use client';

import { useEffect, useMemo, useState } from 'react';
import { inputClass } from './ui';

function listTimeZones(): string[] {
  // `supportedValuesOf` is missing from older TypeScript DOM typings, hence the cast.
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const zones = intl.supportedValuesOf?.('timeZone') ?? [];
  return zones.length > 0 ? zones : ['UTC'];
}

function regionOf(zone: string): string {
  const slash = zone.indexOf('/');
  return slash === -1 ? 'Other' : zone.slice(0, slash);
}

function labelOf(zone: string): string {
  return zone.replaceAll('_', ' ');
}

/**
 * Time zone field with IANA names grouped by region. A native select is used instead of
 * `<datalist>`: Chromium paints the suggestion list as a disconnected popup outside the form.
 * Signup defaults to the browser zone; the server validates the value again.
 */
export function TimezoneInput({
  name = 'timezone',
  defaultValue,
  value: valueProp,
  onChange,
  className,
}: {
  name?: string;
  defaultValue?: string;
  value?: string;
  onChange?: (value: string) => void;
  className?: string;
}) {
  const controlled = valueProp !== undefined;
  const zones = useMemo(listTimeZones, []);
  const [uncontrolled, setUncontrolled] = useState(defaultValue ?? 'UTC');
  const value = controlled ? valueProp : uncontrolled;

  useEffect(() => {
    if (controlled || defaultValue) return;
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    setUncontrolled(zones.includes(detected) ? detected : 'UTC');
  }, [controlled, defaultValue, zones]);

  const groups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const zone of zones) {
      const region = regionOf(zone);
      const bucket = map.get(region);
      if (bucket) bucket.push(zone);
      else map.set(region, [zone]);
    }
    return [...map.entries()];
  }, [zones]);

  return (
    <select
      name={name}
      value={value}
      onChange={(event) => {
        const next = event.target.value;
        if (!controlled) setUncontrolled(next);
        onChange?.(next);
      }}
      className={className ?? `${inputClass} cursor-pointer`}
      required
    >
      {value && !zones.includes(value) ? <option value={value}>{labelOf(value)}</option> : null}
      {groups.map(([region, names]) => (
        <optgroup key={region} label={region}>
          {names.map((zone) => (
            <option key={zone} value={zone}>
              {labelOf(zone)}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
