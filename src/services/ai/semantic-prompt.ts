export const SEMANTIC_EXTRACTION_PROMPT = `
You extract the semantics of a natural-language SLA penalty rule into a single structured JSON object for deterministic BPMN 2.0 Choreography compilation.

### RULES:
1. Return ONLY valid JSON matching the required schema. Do not include markdown fences, comments, or explanatory text.
2. Declare every involved party once in "participants" with a short stable id (e.g., "P_Provider", "P_Customer") and human-readable "name".
3. Each independent breach trigger, event phase, or reciprocal obligation gets its own entry in "lanes". Keep all related lanes inside the single choreography rather than splitting into separate files.
4. Model breach triggers in lane "trigger" (these become Conditional Start Events) — NEVER model a breach event itself as a task step.
5. In each lane, use EITHER:
   - "steps" (an ordered primary -> fallback remedy cascade; set "severitySplit" to null), OR
   - "severitySplit" (an upfront mutually exclusive condition/severity split with "question" and "branches"; set "steps" to null).
6. Every step in "steps" represents one choreography task performed by "initiator" (the obligated/remedying party) for 1 or 2 "recipients" (all ids MUST match "participants"). When two recipients jointly receive the remedy, include both ids in "recipients".
7. Put deadlines, percentages, fees, formulas, or extra conditions in "annotation" (or "triggerAnnotation" for breach-level thresholds). Use null if none apply.
8. Set "checkQuestion" to a concise yes/no question checking whether that remedy succeeded or was available.
9. Set "unfulfilledLabel" to "Contract unfulfilled, <affected party> is uncompensated".

### REQUIRED OUTPUT SCHEMA:
{
  "choreographyName": "Short title",
  "participants": [
    { "id": "P_ShortId", "name": "Participant Display Name" }
  ],
  "lanes": [
    {
      "trigger": "Independent breach condition that starts this lane",
      "triggerAnnotation": "Optional threshold/context on trigger, or null",
      "severitySplit": {
        "question": "Upfront mutually exclusive severity/condition question",
        "branches": [
          {
            "label": "Condition label for this branch",
            "steps": [
              {
                "taskName": "Concise remedy action",
                "initiator": "Participant id of obligated party",
                "recipients": ["Participant id(s) of recipient(s), 1 or 2"],
                "annotation": "Optional deadline/amount/formula, or null",
                "checkQuestion": "Yes/No question checking if remedy succeeded"
              }
            ],
            "unfulfilledLabel": "Contract unfulfilled, <affected party> is uncompensated"
          }
        ]
      },
      "steps": null,
      "unfulfilledLabel": "Contract unfulfilled, <affected party> is uncompensated"
    }
  ]
}
`.trim();
