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
  .flatMap((row) => row.fields.filter(isValue).map((value) => ({ ...row, value })));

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

/** Rows whose value is shown if it comes without its name. Open Connectors sends no types, and always the name. */
const SHOWN_ALONE: Readonly<Record<string, readonly string[]>> = {
  // The list around it says so, or the address (tests/security/output-redaction.test.ts).
  "an entry of a Key-Value Map": ["apiportal.GenericKeyMapEntryValue", "apiportal.KeyMapEntryValue"],
  "a number, a date, a switch or one of a few words": [
    "com.sap.eic.api.JobParameterDate",
    "com.sap.eic.api.JobParameterDuration",
    "com.sap.eic.api.JobParameterInteger",
    "com.sap.eic.api.RuntimeParameterBoolean",
    "com.sap.eic.api.RuntimeParameterCarriageReturnHandling",
    "com.sap.eic.api.RuntimeParameterInt",
    "com.sap.eic.api.RuntimeParameterInvalidCharHandling",
    "com.sap.eic.api.RuntimeParameterLogLevel",
    "com.sap.eic.api.RuntimeParameterSiValue",
    "com.sap.eic.api.RuntimeParameterSolaceTier",
  ],
};

describe("values with their name in another field", () => {
  it("are masked by it in every row of SAP's definitions", () => {
    const others = VALUES.filter((one) => one.fields.filter(isName).every((name) => shown(one, name) !== REDACTED));
    expect([...new Set(others.map(signs))].sort()).toEqual(Object.values(OTHERS).flat().sort());
  });

  it("are masked without it as well, if SAP's type says what they are", () => {
    // The others are what a caller sends to SAP.
    const isAnswer = ({ type }: RowType) => type.includes(".") && !/(?:-create|-update|-createsep|Post)$/i.test(type);
    const named = VALUES.filter(
      (one) => isAnswer(one) && one.fields.filter(isName).some((name) => shown(one, name) === REDACTED),
    );
    expect(named.length).toBeGreaterThan(30);
    const alone = named.filter(({ type, value }) => {
      // OData 4 has the type in a field.
      const sign = type.startsWith("com.sap.eic.") ? { "@odata.type": `#${type}` } : { __metadata: { type } };
      const row: Record<string, unknown> = { ...sign, [value]: "tiger" };
      return redactSensitive(row)[value] !== REDACTED;
    });
    expect([...new Set(alone.map(({ type }) => type))].sort()).toEqual(Object.values(SHOWN_ALONE).flat().sort());
  });

  it("stay as they are next to a harmless name", () => {
    const masked = VALUES.filter((one) => shown(one) !== "tiger");
    // The field itself has the name of a secret. SAP takes such a value and never sends it back.
    expect(masked.map(signs)).toEqual(["EventMesh: apiKeyName, apiKeyValue"]);
  });
});
