'use client';

import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { WEEK_DAYS, collectExtensionNumbers, parseFlow } from '@pbx/ivr';
import type { AudioRef, FlowNodeType } from '@pbx/ivr';
import { idleState } from '@/lib/action-state';
import {
  type EditorFlow,
  type EditorNode,
  NODE_TYPES,
  NODE_TYPE_LABELS,
  addNode,
  describeNode,
  nextFreeDigit,
  removeNode,
} from '@/lib/flow-editor';
import { notify } from '@/components/notice';
import { TimezoneInput } from '@/components/timezone-input';
import { Badge, buttonClass, inputBase } from '@/components/ui';
import { saveFlowAction } from '../actions';

interface Option {
  value: string;
  label: string;
}

export interface FlowEditorProps {
  flowId: string;
  initial: EditorFlow;
  /** Version the editor was loaded from, shown to the user. */
  loadedVersion: number;
  extensions: { number: string; displayName: string }[];
  assets: { id: string; name: string }[];
  timezone: string;
  canEdit: boolean;
}

type NodeOf<T extends FlowNodeType> = Extract<EditorNode, { type: T }>;

interface EditorContext {
  nodes: Option[];
  extensions: { number: string; displayName: string }[];
  assets: { id: string; name: string }[];
}

const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '*', '#'] as const;
const BUILTIN_OPTIONS: Option[] = [
  { value: 'builtin:chime', label: 'Built-in chime' },
  { value: 'builtin:beep', label: 'Built-in beep' },
  { value: 'builtin:ringback', label: 'Built-in ringback tone' },
  { value: 'builtin:silence', label: 'Silence' },
];

const fieldLabel = 'mb-1 block text-xs font-medium text-slate-600';
const smallInput = `${inputBase} py-1.5`;
/** Wide enough for "1"/"*" plus the native chevron, without a gap that sits on "go to". */
const digitSelect =
  'block w-12 shrink-0 rounded-md border border-slate-300 bg-white py-1.5 pl-2 pr-6 ' +
  'text-center text-sm text-slate-900 shadow-sm focus:border-indigo-500 focus:outline-none ' +
  'focus:ring-1 focus:ring-indigo-500';

export function FlowEditor(props: FlowEditorProps) {
  const [flow, setFlow] = useState<EditorFlow>(props.initial);
  const [newType, setNewType] = useState<FlowNodeType>('menu');
  const [pending, setPending] = useState<'draft' | 'publish' | null>(null);

  const analysis = useMemo(() => parseFlow(flow), [flow]);
  const unknownExtensions = useMemo(() => {
    const known = new Set(props.extensions.map((extension) => extension.number));
    return collectExtensionNumbers(flow).filter((number) => !known.has(number));
  }, [flow, props.extensions]);

  const context: EditorContext = {
    nodes: Object.values(flow.nodes).map((node) => ({ value: node.id, label: describeNode(node) })),
    extensions: props.extensions,
    assets: props.assets,
  };

  const setNode = (node: EditorNode): void => {
    setFlow((current) => ({ ...current, nodes: { ...current.nodes, [node.id]: node } }));
  };

  const problems = analysis.ok ? [] : analysis.errors;
  const warnings = analysis.ok ? analysis.warnings : [];

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLElement | null;
        const data = new FormData(event.currentTarget, submitter);
        setPending(data.get('publish') === 'true' ? 'publish' : 'draft');
        void saveFlowAction(idleState, data)
          .then((result) => {
            if (result.message) {
              notify(result.status === 'error' ? 'error' : 'success', result.message);
            }
          })
          .finally(() => setPending(null));
      }}
    >
      <input type="hidden" name="flowId" value={props.flowId} />
      <input type="hidden" name="definition" value={JSON.stringify(flow)} />

      <div className="flex flex-wrap items-end gap-4 rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <div>
          <label className={fieldLabel} htmlFor="entry-node">
            Callers start at
          </label>
          <select
            id="entry-node"
            className={`${smallInput} w-64`}
            value={flow.entryNodeId}
            disabled={!props.canEdit}
            onChange={(event) => setFlow({ ...flow, entryNodeId: event.target.value })}
          >
            {context.nodes.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <p className="text-sm text-slate-500">Editing version {props.loadedVersion}</p>
      </div>

      {Object.values(flow.nodes).map((node) => (
        <NodeCard
          key={node.id}
          node={node}
          isEntry={flow.entryNodeId === node.id}
          canEdit={props.canEdit}
          onChange={setNode}
          onRemove={() => setFlow((current) => removeNode(current, node.id))}
          context={context}
          timezone={props.timezone}
        />
      ))}

      {props.canEdit ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-slate-300 p-4">
          <label className="text-sm font-medium text-slate-700" htmlFor="new-node-type">
            Add a step
          </label>
          <select
            id="new-node-type"
            className={`${smallInput} w-56`}
            value={newType}
            onChange={(event) => setNewType(event.target.value as FlowNodeType)}
          >
            {NODE_TYPES.map((type) => (
              <option key={type} value={type}>
                {NODE_TYPE_LABELS[type]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={buttonClass.secondary}
            onClick={() =>
              setFlow((current) => addNode(current, newType, { timezone: props.timezone }).flow)
            }
          >
            Add
          </button>
        </div>
      ) : null}

      {problems.length > 0 ? (
        <ul
          className="space-y-1 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800"
          role="alert"
        >
          {problems.map((issue, index) => (
            <li key={`${issue.message}-${index}`}>{issue.message}</li>
          ))}
        </ul>
      ) : null}
      {warnings.length > 0 || unknownExtensions.length > 0 ? (
        <ul className="space-y-1 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {warnings.map((issue, index) => (
            <li key={`${issue.message}-${index}`}>{issue.message}</li>
          ))}
          {unknownExtensions.map((number) => (
            <li key={number}>
              Extension {number} does not exist. Calls to it will skip this step.
            </li>
          ))}
        </ul>
      ) : null}

      {props.canEdit ? (
        <div className="flex flex-wrap gap-3">
          <button
            type="submit"
            name="publish"
            value="false"
            disabled={pending !== null || problems.length > 0}
            className={buttonClass.secondary}
          >
            {pending === 'draft' ? 'Saving…' : 'Save as draft version'}
          </button>
          <button
            type="submit"
            name="publish"
            value="true"
            disabled={pending !== null || problems.length > 0}
            className={buttonClass.primary}
          >
            {pending === 'publish' ? 'Saving…' : 'Save and publish'}
          </button>
        </div>
      ) : (
        <p className="text-sm text-slate-500">Only owners and admins can edit call flows.</p>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------------------------
// One card per node
// ---------------------------------------------------------------------------------------------

function NodeCard({
  node,
  isEntry,
  canEdit,
  onChange,
  onRemove,
  context,
  timezone,
}: {
  node: EditorNode;
  isEntry: boolean;
  canEdit: boolean;
  onChange: (node: EditorNode) => void;
  onRemove: () => void;
  context: EditorContext;
  timezone: string;
}) {
  return (
    <fieldset disabled={!canEdit} className="rounded-lg border border-slate-200 bg-white shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <div className="flex items-center gap-2">
          <Badge tone="indigo">{NODE_TYPE_LABELS[node.type]}</Badge>
          <code className="text-xs text-slate-500">{node.id}</code>
          {isEntry ? <Badge tone="green">Start</Badge> : null}
        </div>
        <div className="flex items-center gap-2">
          <input
            aria-label="Step name"
            placeholder="Step name"
            maxLength={80}
            className={`${smallInput} w-48`}
            value={node.label ?? ''}
            onChange={(event) => onChange({ ...node, label: event.target.value || undefined })}
          />
          <button type="button" className={buttonClass.danger} onClick={onRemove}>
            Remove
          </button>
        </div>
      </div>
      <div className="space-y-4 p-4">
        <NodeFields node={node} onChange={onChange} context={context} timezone={timezone} />
      </div>
    </fieldset>
  );
}

function NodeFields({
  node,
  onChange,
  context,
  timezone,
}: {
  node: EditorNode;
  onChange: (node: EditorNode) => void;
  context: EditorContext;
  timezone: string;
}) {
  switch (node.type) {
    case 'menu':
      return <MenuFields node={node} onChange={onChange} context={context} />;
    case 'play':
      return (
        <>
          <AudioField
            label="Message"
            value={node.audio}
            onChange={(audio) => onChange({ ...node, audio: audio ?? node.audio })}
            context={context}
          />
          <TargetField
            label="Then continue with"
            value={node.next}
            onChange={(next) => onChange({ ...node, next })}
            context={context}
            emptyLabel="Hang up"
          />
        </>
      );
    case 'transfer':
      return <TransferFields node={node} onChange={onChange} context={context} />;
    case 'ringGroup':
      return <RingGroupFields node={node} onChange={onChange} context={context} />;
    case 'hold':
      return (
        <>
          <AudioField
            label="Announcement before the music (optional)"
            value={node.announce}
            allowNone
            onChange={(announce) => onChange({ ...node, announce })}
            context={context}
          />
          <NumberField
            label="Hold for (seconds)"
            value={node.durationSec ?? 20}
            min={1}
            max={600}
            onChange={(durationSec) => onChange({ ...node, durationSec })}
          />
          <TargetField
            label="Then continue with"
            value={node.next}
            required
            onChange={(next) => onChange({ ...node, next: next ?? '' })}
            context={context}
          />
        </>
      );
    case 'voicemail':
      return (
        <>
          <AudioField
            label="Greeting (optional)"
            value={node.greeting}
            allowNone
            onChange={(greeting) => onChange({ ...node, greeting })}
            context={context}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={fieldLabel}>Mailbox name</label>
              <input
                className={`${smallInput} w-full`}
                value={node.mailbox ?? 'general'}
                maxLength={32}
                onChange={(event) => onChange({ ...node, mailbox: event.target.value })}
              />
            </div>
            <NumberField
              label="Longest message (seconds)"
              value={node.maxSeconds ?? 120}
              min={5}
              max={300}
              onChange={(maxSeconds) => onChange({ ...node, maxSeconds })}
            />
          </div>
        </>
      );
    case 'hours':
      return <HoursFields node={node} onChange={onChange} context={context} timezone={timezone} />;
    case 'hangup':
      return (
        <div>
          <label className={fieldLabel}>Reason sent to the caller</label>
          <select
            className={`${smallInput} w-64`}
            value={node.cause ?? 'NORMAL_CLEARING'}
            onChange={(event) =>
              onChange({ ...node, cause: event.target.value as NodeOf<'hangup'>['cause'] })
            }
          >
            <option value="NORMAL_CLEARING">Normal hang up</option>
            <option value="USER_BUSY">Busy signal</option>
            <option value="CALL_REJECTED">Call rejected</option>
          </select>
        </div>
      );
  }
}

// ---------------------------------------------------------------------------------------------
// Node type specific fields
// ---------------------------------------------------------------------------------------------

function MenuFields({
  node,
  onChange,
  context,
}: {
  node: NodeOf<'menu'>;
  onChange: (node: EditorNode) => void;
  context: EditorContext;
}) {
  const used = node.options.map((option) => option.digit);
  const free = nextFreeDigit(used);

  return (
    <>
      <AudioField
        label="Menu prompt"
        value={node.prompt}
        onChange={(prompt) => onChange({ ...node, prompt: prompt ?? node.prompt })}
        context={context}
      />
      <div className="space-y-2">
        <p className={fieldLabel}>When the caller presses…</p>
        {node.options.map((option, index) => (
          <div key={index} className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Key"
              className={digitSelect}
              value={option.digit}
              onChange={(event) =>
                onChange({
                  ...node,
                  options: node.options.map((entry, at) =>
                    at === index
                      ? { ...entry, digit: event.target.value as (typeof DIGITS)[number] }
                      : entry,
                  ),
                })
              }
            >
              {DIGITS.map((digit) => (
                <option key={digit} value={digit}>
                  {digit}
                </option>
              ))}
            </select>
            <span className="text-sm text-slate-500">go to</span>
            <select
              aria-label="Go to"
              className={`${smallInput} min-w-0 flex-1`}
              value={option.next}
              onChange={(event) =>
                onChange({
                  ...node,
                  options: node.options.map((entry, at) =>
                    at === index ? { ...entry, next: event.target.value } : entry,
                  ),
                })
              }
            >
              <option value="">Choose a step…</option>
              {context.nodes.map((target) => (
                <option key={target.value} value={target.value}>
                  {target.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={buttonClass.secondary}
              onClick={() =>
                onChange({ ...node, options: node.options.filter((_, at) => at !== index) })
              }
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          className={buttonClass.secondary}
          disabled={!free || node.options.length >= 12}
          onClick={() =>
            free &&
            onChange({
              ...node,
              options: [
                ...node.options,
                { digit: free as (typeof DIGITS)[number], next: context.nodes[0]?.value ?? '' },
              ],
            })
          }
        >
          Add key
        </button>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <NumberField
          label="Seconds to wait for a key"
          value={Math.round((node.timeoutMs ?? 5000) / 1000)}
          min={1}
          max={30}
          onChange={(seconds) => onChange({ ...node, timeoutMs: seconds * 1000 })}
        />
        <NumberField
          label="Attempts"
          value={node.maxAttempts ?? 3}
          min={1}
          max={5}
          onChange={(maxAttempts) => onChange({ ...node, maxAttempts })}
        />
      </div>
      <AudioField
        label="Played after a wrong key (optional)"
        value={node.invalidPrompt}
        allowNone
        onChange={(invalidPrompt) => onChange({ ...node, invalidPrompt })}
        context={context}
      />
      <TargetField
        label="If the caller presses nothing valid"
        value={node.onTimeout}
        onChange={(onTimeout) => onChange({ ...node, onTimeout })}
        context={context}
        emptyLabel="Hang up"
      />
    </>
  );
}

function TransferFields({
  node,
  onChange,
  context,
}: {
  node: NodeOf<'transfer'>;
  onChange: (node: EditorNode) => void;
  context: EditorContext;
}) {
  const target = node.target;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className={fieldLabel}>Connect the caller to</label>
          <select
            className={`${smallInput} w-full`}
            value={target.kind}
            onChange={(event) =>
              onChange({
                ...node,
                target:
                  event.target.value === 'extension'
                    ? { kind: 'extension', extension: context.extensions[0]?.number ?? '' }
                    : { kind: 'external', number: '' },
              })
            }
          >
            <option value="extension">A staff phone (extension)</option>
            <option value="external">An outside number</option>
          </select>
        </div>
        {target.kind === 'extension' ? (
          <div>
            <label className={fieldLabel}>Extension</label>
            <select
              className={`${smallInput} w-full`}
              value={target.extension}
              onChange={(event) =>
                onChange({ ...node, target: { kind: 'extension', extension: event.target.value } })
              }
            >
              <option value="">Choose an extension…</option>
              {context.extensions.map((extension) => (
                <option key={extension.number} value={extension.number}>
                  {extension.number} {extension.displayName}
                </option>
              ))}
              {target.extension &&
              !context.extensions.some((entry) => entry.number === target.extension) ? (
                <option value={target.extension}>{target.extension} (missing)</option>
              ) : null}
            </select>
          </div>
        ) : (
          <div>
            <label className={fieldLabel}>Phone number</label>
            <input
              className={`${smallInput} w-full`}
              value={target.number}
              placeholder="+15551230000"
              onChange={(event) =>
                onChange({ ...node, target: { kind: 'external', number: event.target.value } })
              }
            />
          </div>
        )}
      </div>
      <NumberField
        label="Ring for (seconds)"
        value={node.ringTimeoutSec ?? 25}
        min={5}
        max={120}
        onChange={(ringTimeoutSec) => onChange({ ...node, ringTimeoutSec })}
      />
      <TargetField
        label="If nobody answers"
        value={node.onNoAnswer}
        onChange={(onNoAnswer) => onChange({ ...node, onNoAnswer })}
        context={context}
        emptyLabel="Hang up"
      />
    </>
  );
}

function RingGroupFields({
  node,
  onChange,
  context,
}: {
  node: NodeOf<'ringGroup'>;
  onChange: (node: EditorNode) => void;
  context: EditorContext;
}) {
  const toggle = (number: string): void => {
    const next = node.extensions.includes(number)
      ? node.extensions.filter((entry) => entry !== number)
      : [...node.extensions, number];
    onChange({ ...node, extensions: next });
  };

  return (
    <>
      <div>
        <p className={fieldLabel}>Phones that ring</p>
        {context.extensions.length === 0 ? (
          <p className="text-sm text-slate-500">Create extensions first.</p>
        ) : (
          <div className="flex flex-wrap gap-3">
            {context.extensions.map((extension) => (
              <label
                key={extension.number}
                className="flex items-center gap-1.5 text-sm text-slate-700"
              >
                <input
                  type="checkbox"
                  checked={node.extensions.includes(extension.number)}
                  onChange={() => toggle(extension.number)}
                />
                {extension.number} {extension.displayName}
              </label>
            ))}
          </div>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className={fieldLabel}>How they ring</label>
          <select
            className={`${smallInput} w-full`}
            value={node.strategy ?? 'simultaneous'}
            onChange={(event) =>
              onChange({ ...node, strategy: event.target.value as NodeOf<'ringGroup'>['strategy'] })
            }
          >
            <option value="simultaneous">All at once</option>
            <option value="sequential">One after another</option>
          </select>
        </div>
        <NumberField
          label="Ring for (seconds)"
          value={node.ringTimeoutSec ?? 25}
          min={5}
          max={120}
          onChange={(ringTimeoutSec) => onChange({ ...node, ringTimeoutSec })}
        />
      </div>
      <TargetField
        label="If nobody answers"
        value={node.onNoAnswer}
        onChange={(onNoAnswer) => onChange({ ...node, onNoAnswer })}
        context={context}
        emptyLabel="Hang up"
      />
    </>
  );
}

function HoursFields({
  node,
  onChange,
  context,
  timezone,
}: {
  node: NodeOf<'hours'>;
  onChange: (node: EditorNode) => void;
  context: EditorContext;
  timezone: string;
}) {
  const setWindow = (index: number, patch: Partial<NodeOf<'hours'>['windows'][number]>): void =>
    onChange({
      ...node,
      windows: node.windows.map((window, at) => (at === index ? { ...window, ...patch } : window)),
    });

  return (
    <>
      <div>
        <label className={fieldLabel}>Time zone</label>
        <TimezoneInput
          name="hoursTimezone"
          value={node.timezone}
          onChange={(next) => onChange({ ...node, timezone: next })}
          className={`${smallInput} w-full max-w-md cursor-pointer`}
        />
        {node.timezone !== timezone ? (
          <p className="mt-1 text-xs text-slate-500">Your business time zone is {timezone}.</p>
        ) : null}
      </div>

      <div className="space-y-3">
        <p className={fieldLabel}>Open during</p>
        {node.windows.map((window, index) => (
          <div key={index} className="flex flex-wrap items-center gap-3 rounded-md bg-slate-50 p-3">
            <div className="flex flex-wrap gap-2">
              {WEEK_DAYS.map((day) => (
                <label
                  key={day}
                  className="flex items-center gap-1 text-sm capitalize text-slate-700"
                >
                  <input
                    type="checkbox"
                    checked={window.days.includes(day)}
                    onChange={() =>
                      setWindow(index, {
                        days: window.days.includes(day)
                          ? window.days.filter((entry) => entry !== day)
                          : [...window.days, day],
                      })
                    }
                  />
                  {day}
                </label>
              ))}
            </div>
            <input
              aria-label="Opens"
              className={`${smallInput} w-24`}
              value={window.open}
              placeholder="09:00"
              onChange={(event) => setWindow(index, { open: event.target.value })}
            />
            <span className="text-sm text-slate-500">to</span>
            <input
              aria-label="Closes"
              className={`${smallInput} w-24`}
              value={window.close}
              placeholder="17:00"
              onChange={(event) => setWindow(index, { close: event.target.value })}
            />
            <button
              type="button"
              className={buttonClass.secondary}
              onClick={() =>
                onChange({ ...node, windows: node.windows.filter((_, at) => at !== index) })
              }
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          className={buttonClass.secondary}
          disabled={node.windows.length >= 14}
          onClick={() =>
            onChange({
              ...node,
              windows: [...node.windows, { days: ['sat'], open: '10:00', close: '14:00' }],
            })
          }
        >
          Add hours
        </button>
        <p className="text-xs text-slate-500">
          Use 24 hour times. 24:00 means midnight. For overnight hours add two entries.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <TargetField
          label="When open, go to"
          value={node.open}
          required
          onChange={(open) => onChange({ ...node, open: open ?? '' })}
          context={context}
        />
        <TargetField
          label="When closed, go to"
          value={node.closed}
          required
          onChange={(closed) => onChange({ ...node, closed: closed ?? '' })}
          context={context}
        />
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Small inputs
// ---------------------------------------------------------------------------------------------

function TargetField({
  label,
  value,
  onChange,
  context,
  required = false,
  emptyLabel = 'Choose a step…',
}: {
  label: string;
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  context: EditorContext;
  required?: boolean;
  emptyLabel?: string;
}): ReactNode {
  return (
    <div>
      <label className={fieldLabel}>{label}</label>
      <select
        className={`${smallInput} w-full`}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value || undefined)}
      >
        <option value="">{required ? 'Choose a step…' : emptyLabel}</option>
        {context.nodes.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <div>
      <label className={fieldLabel}>{label}</label>
      <input
        type="number"
        className={`${smallInput} w-28`}
        value={value}
        min={min}
        max={max}
        onChange={(event) => {
          const parsed = Number(event.target.value);
          if (Number.isFinite(parsed)) onChange(Math.min(max, Math.max(min, Math.round(parsed))));
        }}
      />
    </div>
  );
}

function audioToValue(ref: AudioRef | undefined): string {
  if (!ref) return '';
  return ref.kind === 'asset' ? `asset:${ref.assetId}` : `builtin:${ref.name}`;
}

function valueToAudio(value: string): AudioRef | undefined {
  const [kind, rest] = value.split(':');
  if (kind === 'asset' && rest) return { kind: 'asset', assetId: rest };
  if (kind === 'builtin' && rest) {
    return { kind: 'builtin', name: rest as Extract<AudioRef, { kind: 'builtin' }>['name'] };
  }
  return undefined;
}

function AudioField({
  label,
  value,
  onChange,
  context,
  allowNone = false,
}: {
  label: string;
  value: AudioRef | undefined;
  onChange: (value: AudioRef | undefined) => void;
  context: EditorContext;
  allowNone?: boolean;
}) {
  const current = audioToValue(value);
  const known =
    current === '' ||
    BUILTIN_OPTIONS.some((option) => option.value === current) ||
    context.assets.some((asset) => `asset:${asset.id}` === current);

  return (
    <div>
      <label className={fieldLabel}>{label}</label>
      <select
        className={`${smallInput} w-72`}
        value={current}
        onChange={(event) => onChange(valueToAudio(event.target.value))}
      >
        {allowNone ? <option value="">None</option> : null}
        {BUILTIN_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
        {context.assets.map((asset) => (
          <option key={asset.id} value={`asset:${asset.id}`}>
            {asset.name}
          </option>
        ))}
        {!known ? <option value={current}>Missing audio file</option> : null}
      </select>
      {context.assets.length === 0 ? (
        <p className="mt-1 text-xs text-slate-500">Upload your own recordings on the Audio page.</p>
      ) : null}
    </div>
  );
}
