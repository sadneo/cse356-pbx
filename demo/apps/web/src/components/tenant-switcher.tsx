'use client';

import { inputClass } from './ui';

/** Dropdown that switches the active business; it submits as soon as the selection changes. */
export function TenantSwitcher({
  action,
  current,
  options,
}: {
  action: (formData: FormData) => Promise<void>;
  current: string;
  options: { id: string; name: string }[];
}) {
  return (
    <form action={action}>
      <label className="sr-only" htmlFor="tenant-switcher">
        Business
      </label>
      <select
        id="tenant-switcher"
        name="tenantId"
        // Remount when the session tenant changes (Add a business). defaultValue alone stays stale
        // because this client select lives in a layout that does not unmount.
        key={current}
        defaultValue={current}
        className={`${inputClass} cursor-pointer`}
        onChange={(event) => event.currentTarget.form?.requestSubmit()}
      >
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    </form>
  );
}
