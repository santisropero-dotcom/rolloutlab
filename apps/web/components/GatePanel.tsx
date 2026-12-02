import type { GateVerdict } from "@rolloutlab/metrics";
import type { GateReport } from "../lib/release-api";

const VERDICT = {
  pass: { icon: "✓", label: "Pass", summary: "All release gates pass; the rollout may widen." },
  fail: { icon: "✕", label: "Blocked", summary: "A release gate is breached; expansion is blocked." },
  insufficient_data: {
    icon: "…",
    label: "Waiting for data",
    summary: "Not enough traffic yet to judge; expansion waits.",
  },
} satisfies Record<GateVerdict, { icon: string; label: string; summary: string }>;

/** The current gate verdict and every rule behind it, worst first. */
export function GatePanel({ report }: { report: GateReport }) {
  const { evaluation } = report;
  const verdict = VERDICT[evaluation.verdict];
  const order: Record<GateVerdict, number> = { fail: 0, insufficient_data: 1, pass: 2 };
  const checks = [...evaluation.checks].sort((a, b) => order[a.verdict] - order[b.verdict]);

  return (
    <section className="card" aria-labelledby="gates-heading">
      <h2 id="gates-heading">Release gates</h2>
      <p className={`verdict verdict-${evaluation.verdict}`}>
        <span aria-hidden="true">{verdict.icon}</span> <strong>{verdict.label}</strong> —{" "}
        {verdict.summary}
      </p>
      <ul className="gate-checks">
        {checks.map((check) => (
          <li key={check.rule} className={`verdict-${check.verdict}`}>
            <span aria-hidden="true">{VERDICT[check.verdict].icon}</span>{" "}
            <code>{check.rule}</code> <span className="visually-hidden">{VERDICT[check.verdict].label}:</span>{" "}
            {check.message}
          </li>
        ))}
      </ul>
      <p className="hint">
        {report.policy.source === "default" ? "Default policy" : "Custom policy"} · judged{" "}
        {evaluation.eventCount} events
        {report.metricsComputedAt ? ` computed ${report.metricsComputedAt}` : ""}. Gates compare
        cohorts; they do not show the change caused the difference.
      </p>
    </section>
  );
}
