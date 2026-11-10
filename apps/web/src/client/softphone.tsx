import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { orpc } from "./api.ts";
import { ErrorNotice } from "./components.tsx";
import { Phone, initialPhoneState } from "./phone.ts";

export function Softphone() {
  const queryClient = useQueryClient();
  const audio = useRef<HTMLAudioElement>(null);
  const phone = useRef<Phone | null>(null);
  const [state, setState] = useState(initialPhoneState);
  const [destination, setDestination] = useState("");
  const [error, setError] = useState<unknown>();
  const [generation, setGeneration] = useState(0);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!audio.current) return;
    const instance = new Phone(audio.current, setState, () => {
      void queryClient.invalidateQueries({ queryKey: orpc.calls.key() });
    });
    phone.current = instance;
    setState(initialPhoneState);
    void instance.start();
    return () => {
      phone.current = null;
      void instance.stop();
    };
  }, [queryClient, generation]);

  async function action(work: (instance: Phone) => Promise<unknown>) {
    if (!phone.current || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await work(phone.current);
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-label="Softphone">
      <h2>Softphone</h2>
      <p role="status">{state.status}</p>
      <ErrorNotice error={error} />
      <label>
        Extension
        <select
          aria-label="Extension"
          data-testid="softphone-extension"
          value={state.extension?.id ?? ""}
          disabled
        >
          {state.extension ? (
            <option value={state.extension.id}>
              {state.extension.number} — {state.extension.displayName}
            </option>
          ) : (
            <option value="">No assigned extension</option>
          )}
        </select>
      </label>
      <label>
        Destination
        <input
          data-testid="softphone-number"
          value={destination}
          onChange={(event) => setDestination(event.target.value)}
        />
      </label>
      <div id="phone-buttons">
        <button
          data-testid="softphone-call"
          disabled={pending || !state.registered || state.active}
          onClick={() => void action((instance) => instance.call(destination))}
        >
          Call
        </button>
        <button
          data-testid="softphone-answer"
          disabled={pending || !state.incoming}
          onClick={() => void action((instance) => instance.answer())}
        >
          Answer
        </button>
        <button
          data-testid="softphone-hangup"
          disabled={pending || !state.active}
          onClick={() => void action((instance) => instance.hangup())}
        >
          Hang up
        </button>
        <button
          data-testid="softphone-hold"
          disabled={pending || !state.established}
          onClick={() => void action((instance) => instance.hold())}
        >
          {state.held ? "Resume" : "Hold"}
        </button>
        <button
          data-testid="softphone-transfer-blind"
          disabled={pending || !state.established}
          onClick={() => void action((instance) => instance.transfer(destination))}
        >
          Blind transfer
        </button>
        <button
          data-testid="softphone-transfer-attended"
          disabled={pending || !state.established || state.canComplete}
          onClick={() => void action((instance) => instance.consult(destination))}
        >
          Start attended transfer
        </button>
        <button
          data-testid="softphone-transfer-complete"
          disabled={pending || !state.canComplete}
          onClick={() => void action((instance) => instance.complete())}
        >
          Complete transfer
        </button>
      </div>
      <p data-testid="softphone-incoming" hidden={!state.incoming}>
        Incoming call
      </p>
      <div id="dtmf">
        {Array.from("123456789*0#", (digit) => (
          <button
            key={digit}
            data-testid={`softphone-dtmf-${digit === "*" ? "star" : digit === "#" ? "hash" : digit}`}
            disabled={pending || !state.established}
            onClick={() => void action((instance) => instance.dtmf(digit))}
          >
            {digit}
          </button>
        ))}
      </div>
      <button
        disabled={pending || state.active}
        onClick={() =>
          void action(async (instance) => {
            await instance.stop();
            setGeneration((value) => value + 1);
          })
        }
      >
        Reconnect phone
      </button>
      <audio ref={audio} autoPlay />
    </section>
  );
}
