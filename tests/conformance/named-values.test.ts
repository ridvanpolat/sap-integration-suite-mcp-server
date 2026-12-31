/**
 * tests/conformance/named-values.test.ts
 *
 * SAP sends many things as a name and a value in two fields, so masking by the name of a field doesn't find a secret
 * there. The rule for such rows (ADR 0008) has to know each of them, and SAP's definitions in specs/ have them all.
 */

import { describe, expect, it } from "vitest";
import { REDACTED, redactSensitive } from "../../src/core/redaction.js";
import { loadRowTypes, type RowType } from "./definitions.js";

const isValue = (field: string) => /value$/i.test(field);
const isName = (field: string) => /(?:name|key)$|^p?id$/i.test(field);

/** Every field with a value in a row that has a name as well. */
const VALUES = loadRowTypes()
  .filter(({ fields }) => fields.some(isName))
  .flatMap(({ domain, fields }) => fields.filter(isValue).map((value) => ({ domain, fields, value })));

/** The value of a row in a result, if the field `name` has the name of a secret, and if none has. */
function shown({ fields, value }: RowType & { readonly value: string }, name?: string): unknown {
  const row: Record<string, unknown> = Object.fromEntries(fields.map((field) => [field, "harmless"]));
  if (name) row[name] = "db_password";
  row[value] = "tiger";
  return redactSensitive({ results: [row] }).results[0]?.[value];
}

/** What tells such rows apart. */
const signs = ({ domain, fields, value }: RowType & { readonly value: string }) =>
  `${domain}: ${[...fields.filter((field) => isName(field) || field === "ContentType"), value].join(", ")}`;

/** Values that aren't what the name next to them stands for, or that nobody could work without. */
const OTHERS: Readonly<Record<string, readonly string[]>> = {
  "a file": ["CloudIntegration: Pid, Id, ContentType, Value", "EdgeIntegrationCell: Pid, Id, ContentType, Value"],
  "the two sides of an entry in a value mapping": ["CloudIntegration: Id, Value"],
  "a number range": [
    "CloudIntegration: Name, CurrentValue",
    "CloudIntegration: Name, MaxValue",
    "CloudIntegration: Name, MinValue",
  ],
  "what an access policy is for": [
    "CloudIntegration: Id, Name, ConditionValue",
    "CloudIntegration: Name, ConditionValue",
  ],
  "a metric": ["EdgeIntegrationCell: MetricKey, ExpectedValue", "EdgeIntegrationCell: MetricKey, MetricValue"],
  "part of an assessment": [
    "IntegrationAssessment: Id, KeyCharacteristicValue",
    "IntegrationAssessment: Id, RecommendationValue",
  ],
  "an example": ["OpenConnectors: id, name, displayName, primaryKey, sampleValue"],
};

describe("values with their name in another field", () => {
  it("are masked by it in every row of SAP's definitions", () => {
    const others = VALUES.filter((one) => one.fields.filter(isName).every((name) => shown(one, name) !== REDACTED));
    expect([...new Set(others.map(signs))].sort()).toEqual(Object.values(OTHERS).flat().sort());
  });

  it("stay as they are next to a harmless name", () => {
    const masked = VALUES.filter((one) => shown(one) !== "tiger");
    // The field itself has the name of a secret. SAP takes such a value and never sends it back.
    expect(masked.map(signs)).toEqual(["EventMesh: apiKeyName, apiKeyValue"]);
  });
});
