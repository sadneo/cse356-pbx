'use client';

import { useEffect, useId, useState } from 'react';
import { inputClass } from './ui';

/**
 * Time zone field with the browser's own zone as the default and a list of IANA names to pick
 * from. The server validates the value again, so this is only a convenience.
 */
export function TimezoneInput({
  name = 'timezone',
  defaultValue,
}: {
  name?: string;
  defaultValue?: string;
}) {
  const listId = useId();
  const [zones, setZones] = useState<string[]>([]);
  const [value, setValue] = useState(defaultValue ?? 'UTC');

  useEffect(() => {
    // `supportedValuesOf` is missing from older TypeScript DOM typings, hence the cast.
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    setZones(intl.supportedValuesOf?.('timeZone') ?? []);
    if (!defaultValue) setValue(Intl.DateTimeFormat().resolvedOptions().timeZone);
  }, [defaultValue]);

  return (
    <>
      <input
        name={name}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        list={listId}
        className={inputClass}
        autoComplete="off"
        required
      />
      <datalist id={listId}>
        {zones.map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
    </>
  );
}
