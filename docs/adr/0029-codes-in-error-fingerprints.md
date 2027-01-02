# ADR 0029 — Codes stay in the fingerprint of an error

- Status: Accepted (owner decision of 2027-01-02)
- Related: ADR 0016 (structured results), section 1

## Context

The fingerprint of an error is the same wherever that error occurs. People and programs keep it, for example in a
ticket, to recognise an error that they know. `error-fingerprint/v1` was made of the error text without its IDs, times
and numbers. It took out every number, so these two were one error:

| Error text | What v1 left of it |
|---|---|
| `HTTP operation failed invoking https://erp.acme.example/orders with statusCode: 401` | `… with statusCode: #` |
| `HTTP operation failed invoking https://erp.acme.example/orders with statusCode: 503` | `… with statusCode: #` |

One is a logon that the receiver refuses, the other a receiver that is down. The codes of databases, of SAP's own
messages, of mail servers and of banks were lost in the same way. Whoever looks up what helped the last time can get the
answer for another error.

The other way round, v1 gave one error several fingerprints if its text had a list of items, a hexadecimal ID, an IPv6
address, an IBAN or a date in German.

ADR 0016 says that other rules get another name, and come with a major version only.

## Decision

1. **`error-fingerprint/v2` keeps a number if the words around it say that it is a code.** A code says what kind of
   error it is. All other numbers say which document, how many or when. They are taken out as before.

   | Stays | Is taken out |
   |---|---|
   | `statusCode: 401`, `returned 503 for order …` | `order 4711`, `returned 450 rows` |
   | `SQLCODE=-803`, `ORA-00001`, `"code":"M7/021"` | `company code 1000`, `Error: 4711 doesn't exist` |
   | `IDoc status 51`, `exit code 1`, `rejected: AM04` | `status 3 of 12 steps`, `450 error messages` |
   | `Fehlercode 1205`, `hata kodu: 1205` | `Auftrag 4711`, `17 hata kodu bulundu` |

   The words are English, German and Turkish. Behind a status such as 503 mostly nothing may follow that it could count,
   so `returned 450 rows` isn't one. At the end of a line it is one: SAP writes `HttpResponseException: 401`, and
   `The MPL ID for the failed message is : …` below it. In a list of counts it isn't, such as `Records failed: 417` above
   `Records ok: 12`.

2. **Of a name made of words and numbers the words stay**: `IF0012_Order_Outbound` becomes `IF#_Order_Outbound`. v1 took
   every word of 16 or more characters with three digits for an ID, and nothing of it was left.

3. **v2 also takes out what v1 missed**:

   - hexadecimal IDs, IDs in Base64, those of Salesforce, tokens, IBANs, and what follows a name such as `Request ID:`
     or `"traceId":`, if it has a digit or is long
   - IPv6 addresses, the addresses of Java objects, and the server of Microsoft 365 that has answered
   - durations such as `PT1M30S`, dates in German and Turkish, weekdays next to a date, and time zones

   Several of a kind in a row count as one, so `Items 10, 20 and 30` is the same error as `Items 10`. An answer in the
   text that is escaped for XML (`&lt;code&gt;401`) is read like one that isn't.

4. **The rules of v2 don't change.** They are in `error-codes.ts` and `error-fingerprint.ts`. A rule that gives any text
   another value makes a v3, and that takes a major version. The tests pin the values of more than 3,400 texts.

5. **The server returns v2 only.** `fingerprint_format` names it next to every fingerprint.

## What the rules were checked with

`tests/domains/error-texts.ts` has 681 groups of different errors and 467 groups of texts that are one error, in the
forms of SAP's adapters, Camel, Java, databases, mail servers, banks and scripts:

| Rules | Different errors told apart | One error recognised as one |
|---|---|---|
| v1: no number stays | 8 of 681 | 232 of 467 |
| Every number of up to four digits stays | 632 of 681 | 19 of 467 |
| v2 | 681 of 681 | 467 of 467 |

These texts were collected while the rules were written. They show what the rules are for, and not how often they are
right about a text that nobody has seen yet. For that, a reviewer wrote texts of their own, three times, each time before
they read the rules. They aren't in the repository. In each field stands how many different errors were told apart, and
how many that are one were recognised as one:

| Rules | First: 156 and 193 | Second: 74 and 58 | Third: 29 and 26 |
|---|---|---|---|
| v1 | 5 and 167 | 35 and 37 | 0 and 14 |
| v2 as the reviewer got it | 115 and 175 | 70 and 48 | 28 and 25 |
| v2 with what the review found | 134 and 185 | 74 and 53 | 29 and 26 |

What is still wrong there is under *Consequences*. Three more checks:

- SAP's API definitions in `specs/` have 25,922 numbers in 12,050 lines. 351 of them stay, and all of these are status
  codes.
- Every part of the rules is needed. Each word, condition and limit was taken out or moved by one, 1,937 times. At least
  one of the pinned texts got another value, except for 18 times. Those can't change a result, and half of them keep long
  texts fast, which other tests notice.
- No text was found that makes the rules slow. An expression can take exponential time if it can read the same text in
  two ways. A program looked at each of them, and none can. Another one repeated every sequence of one to three
  characters, from 29 kinds, 25,259 in all. Neither a rule alone nor all of them together took more time for one of these
  than its length explains. The tests have 200,000 characters of whatever a rule looks for, and names that are none at
  their end.

## Alternatives considered

- **Every number of up to four digits stays.** That is simple, and no list of words is needed. But an item, an attempt
  and a duration are short numbers as well. One error would get a new fingerprint nearly every time.
- **A field of its own for the codes, and v1 as it is.** No stored value would change. But every program would have to
  compare two fields, and one that doesn't would still mix up the errors.
- **Both fingerprints for a while.** Stored values can't be carried over, because one value of v1 can stand for several
  errors.
- **Ports and line numbers stay, too.** They can say which system or which step it was. But they change when somebody
  edits a script, and then the same error would be a new one.

## Consequences

- Stored fingerprints of v1 don't match any more. Whoever kept the name of the format with them can see that.
- `sap_cpi_summarize_failures` can list two errors where it listed one before, for example one with 401 and one with
  503.
- A number that no rule takes for a code is taken out, as in v1. Mostly the words of the message still tell the errors
  apart. That goes for
  - ports, line numbers, and the numbers in the names of integration flows and scripts
  - a message of ABAP that stands alone, without a word such as `code` or `Message no.`: `M7 021`
  - a status in front of a word that the rules don't know, which it could count: `returned 503 unexpectedly`
  - codes that stand alone, such as `FORG0001` and `cvc-complex-type.3.2.2` of XML tools, `Msg 2627` of SQL Server and
    `SQL0803N` of Db2
  - numbers of six or more digits behind the word `code` alone, and codes with words in other languages.
- A number that only reads like a code stays. Then one error has several fingerprints: `vendor code 10023` for a
  supplier, `expected 512 bytes but received 503`, or a count from 400 to 599 that stands alone, such as
  `Messages failed: 417`. The same goes for what no rule takes for an ID or a list: a short ID without any digit, an IBAN
  with letters in groups of four, or a list in JSON whose objects have several fields.
