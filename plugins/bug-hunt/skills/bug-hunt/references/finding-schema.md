# Output schema

Keys stay in English; free-text values use the report language from the config.

`EVIDENCE` = `evidence.run_dir` from the profile (e.g. `.bug-hunt/202612161730` or
`<spec>/evidence/bug-hunt/202612161730`). Every path inside the YAML files (`probe_copy`, screenshots) is relative to
`EVIDENCE`; `probe` is relative to the repo root.

## Hunter file: `EVIDENCE/hunt-<batch>.yaml`
```yaml
batch: backend-data
categories: [money-stock-invariants, tenancy-isolation]
budget: { minutes_used: 12, tool_calls: 31 }
disposable_databases_created: []        # the orchestrator drops them
hypotheses:
  - id: H-backend-data-01
    category: money-stock-invariants
    title: "Return after two purchases leaves onHand × average ≠ Σ ledger value"
    motivated_by: "spec.md § Expected (INV-04) + weighted-average-calculator.ts:88"
    surface: backend                    # backend | web | web-ui | mobile
    rule: ""                            # design-conformance: the rule/token/contract line broken (file:line)
    status: confirmed                   # confirmed | refuted | unproven | blocked
    severity: major                     # blocker | major | minor   (confirmed / unproven only)
    probe: libs/domain/src/entities/inventory/__bughunt__/backend-data--money-reentry.bughunt.spec.ts
    probe_copy: probes/backend-data--money-reentry.bughunt.spec.ts
    repro: "pnpm exec jest libs/domain/src/entities/inventory/__bughunt__/backend-data--money-reentry.bughunt.spec.ts"
    expected: "average 84.4048; onHand × average == Σ ledger (1519.2864)"
    actual: "average 85.2101; drift 14.4936"
    why_it_matters: "valuation and later COGS inherit the drift"
    reason: ""                          # required for unproven / blocked
```

Severity:
- **blocker:** data or money loss/corruption, cross-tenant leak, privilege escalation, crash of a main flow.
- **major:** wrong result shown or persisted, broken invariant, main flow broken on a supported viewport/platform.
- **minor:** rare edge with bounded impact, wrong UI message/state without data loss.

## Verifier file: `EVIDENCE/verify-<batch>.yaml`
```yaml
verdicts:
  - id: H-backend-data-01
    verdict: CONFIRMED                  # CONFIRMED | REJECTED | NEEDS-HUMAN | OVERTURNED (refuted that was wrong)
    rerun_exit: 1
    failed_where: "backend-data--money-reentry.bughunt.spec.ts:41 expect(avg).toBe(84.4048)"
    check_expectation: "the assertion encodes INV-04 as spec.md § Expected states it"
    reachability: "WO_RETURN via POST …/returns after a purchase recalculates the average"
    reason: ""                          # required for REJECTED / NEEDS-HUMAN
    question: ""                        # NEEDS-HUMAN: the concrete question for the user
    severity: major
    overturned: false                   # true when a refuted hypothesis was re-probed by the verifier and confirmed
```

## Final report: `EVIDENCE/report.yaml` and `EVIDENCE/report.md`
`report.yaml`: merged findings with the final verdict (CONFIRMED [optionally `overturned: true`] | NEEDS-HUMAN |
REJECTED | OVERTURNED | DISMISSED with `decision`); duplicates merged with `from: [ids]`. `report.md`: tables for
humans — Confirmed (with repro), Needs human, Verify locally (unproven), Refuted (one line each), Overturned (refutations
found invalid, to re-hunt), cost.
