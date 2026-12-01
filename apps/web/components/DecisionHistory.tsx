import type { RolloutProgress } from "../lib/release-api";
import {
  STATUS_LABEL,
  buildDecisionHistory,
  explainStop,
  formatDecisionTime,
  type DecisionGate,
} from "../lib/decision-history";

const GATE_LABEL = { pass: "passed", fail: "blocked", insufficient_data: "waiting for data" } as const;

function GateNote({ gate }: { gate: DecisionGate }) {
  return (
    <details className="decision-gate">
      <summary>
        Gate {GATE_LABEL[gate.verdict]} on {gate.eventCount} events
        {gate.digest ? (
          <>
            {" "}
            (metrics <code>{gate.digest}</code>)
          </>
        ) : null}
      </summary>
      <ul className="gate-checks">
        {gate.checks.map((check) => (
          <li key={check.rule} className={`verdict-${check.verdict}`}>
            <code>{check.rule}</code> {check.message}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * Every rollout decision, newest first, with who made it and why. When the
 * rollout is paused or rolled back, the reason is repeated at the top.
 */
export function DecisionHistory({ progress }: { progress: RolloutProgress }) {
  const entries = buildDecisionHistory(progress.history);
  const stop = explainStop(progress);

  return (
    <section className="card" aria-labelledby="history-heading">
      <h2 id="history-heading">Decision history</h2>
      {stop ? (
        <p className={`decision-stop decision-stop-${stop.status}`} role="status">
          <strong>{STATUS_LABEL[stop.status]}</strong> by <code>{stop.entry.actor}</code> at{" "}
          <time dateTime={stop.entry.at}>{formatDecisionTime(stop.entry.at)}</time>:{" "}
          {stop.entry.reason ?? "no reason recorded"}
        </p>
      ) : null}
      {entries.length === 0 ? (
        <p>No decisions yet. The rollout has not been started.</p>
      ) : (
        <ol className="decision-list" reversed>
          {entries.map((entry) => (
            <li key={entry.sequence} className={entry.stop ? "decision decision-stop-entry" : "decision"}>
              <p className="decision-title">
                <strong>{entry.title}</strong>{" "}
                <span className="hint">
                  #{entry.sequence} · <code>{entry.actor}</code> ·{" "}
                  <time dateTime={entry.at}>{formatDecisionTime(entry.at)}</time>
                </span>
              </p>
              <p className="decision-change">{entry.change}</p>
              {entry.reason ? <p className="decision-reason">“{entry.reason}”</p> : null}
              {entry.gate ? <GateNote gate={entry.gate} /> : null}
            </li>
          ))}
        </ol>
      )}
      <p className="hint">
        Advances are recorded with the gate verdict that allowed them. Blocked advance attempts
        are refused by the API and do not appear here.
      </p>
    </section>
  );
}
