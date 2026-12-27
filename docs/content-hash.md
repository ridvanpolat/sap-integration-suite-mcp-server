# content-hash/v1

A hash that identifies the content of an integration artifact, as SAP exports it in a ZIP archive. Equal hashes
mean equal content, on the same tenant or on two. `sap_cpi_describe_integration_flow` and
`sap_cpi_read_artifact_content` return it as `content_hash`. The latter also returns the SHA-256 of each file from step
4 below. The reasons are in [ADR 0019](adr/0019-describing-an-integration-flow.md).

Any program can compute it. [v1-vectors.json](../schemas/content-hash/v1-vectors.json) has files, in Base64, with
the hash they must give.

## The rules

1. Take every file in the archive with its path. Directories, which are the entries whose name ends with `/`, are
   left out, and so are times, permissions, comments and the order in the archive.
2. If a path has a control character (U+0000 to U+001F, or U+007F), there is no hash. The same holds for an
   archive in which a path appears twice.
3. If a path ends with `.prop` or `.properties`, in lower case, take out every date line (below) with its line
   end. No other byte of a file changes.
4. Compute the SHA-256 of each file.
5. Write one line per file: the SHA-256 in 64 lower-case hexadecimal digits, two spaces, the path in UTF-8, and a
   line feed (`0A`). Sort the lines by path, comparing the bytes of its UTF-8 form.
6. The hash is the SHA-256 of these lines, in lower-case hexadecimal digits. Of no files it is the SHA-256 of
   nothing.

## The date line

Java writes the time into a properties file whenever it saves one, so that two exports of the same content could
differ in it. A line ends with a line feed or at the end of the file, and can have a carriage return before that. A
date line has no more than this:

```
#Sun Dec 22 13:40:35 UTC 2019
```

That is `#`, then six parts with one space between them:

| Part | Form |
|---|---|
| Day of the week | `Sun`, `Mon`, `Tue`, `Wed`, `Thu`, `Fri` or `Sat` |
| Month | `Jan`, `Feb`, `Mar`, `Apr`, `May`, `Jun`, `Jul`, `Aug`, `Sep`, `Oct`, `Nov` or `Dec` |
| Day | two digits |
| Time | two digits each for hour, minute and second, with `:` between them |
| Time zone | 1 to 40 visible ASCII characters |
| Year | four digits |

## Check it by hand

The lines have the form that `sha256sum` writes. For an archive without date lines, and paths without a backslash,
this gives the same hash:

```sh
mkdir content && cd content && unzip -q ../flow.zip
find . -type f -printf '%P\0' | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum
```

## What it covers

Everything in the archive, including the manifest, which holds the version, and the values of externalized
parameters. A new version therefore has a new hash even if nothing else changed. Settings that SAP keeps outside the
archive, such as credentials, aren't covered.

A change to these rules that gives any input another hash is a new format, `content-hash/v2`.
