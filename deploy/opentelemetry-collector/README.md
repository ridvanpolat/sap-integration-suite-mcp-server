# Audit records to a SIEM

The server writes its [audit records](../../docs/operations.md#audit-records-of-agent-calls) to a file or to
`stderr` and sends them nowhere. These examples let the
[OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) pick them up and send them on over OTLP.
Adapt them to your SIEM.

| File | Contents |
|---|---|
| `file.yaml` | Reads records from files (`MCP_AUDIT_OUTPUT=<path>`) |
| `containers.yaml` | Reads records from the output of pods (`MCP_AUDIT_OUTPUT=stderr`) and leaves out the server's log lines |
| `compose.yaml` | Runs the Collector with `file.yaml`, pinned to a version and its digest |

If your SIEM doesn't take OTLP, replace `otlp_http` in both places by one of the
[other exporters](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter) and keep
`retry_on_failure` and `sending_queue`.

## Records in files

```bash
export AUDIT_DIRECTORY=/var/log/sap-integration-suite-mcp-server   # where the servers write
export COLLECTOR_STATE=/var/lib/audit-collector                     # has to exist, and to survive a restart
export COLLECTOR_USER="$(id -u sap-mcp):$(id -g sap-mcp)"           # the user the server runs as
export SIEM_OTLP_ENDPOINT=https://siem.example.com:4318             # without /v1/logs
export SIEM_AUTHORIZATION="Bearer <token>"
docker compose -f deploy/opentelemetry-collector/compose.yaml up -d
```

- **Names.** The Collector reads `*.ndjson` in that directory, so name the file for example `audit.ndjson`.
- **Permissions.** The server creates the file for its own user only (mode `0600`). Run the Collector as the
  same user, or create the file yourself beforehand with a group that both are in. The server keeps the
  permissions of a file that is there.
- **Rotation.** Move the file away; the server notices and starts a new one. With `logrotate`:

  ```
  /var/log/sap-integration-suite-mcp-server/audit.ndjson {
      daily
      rotate 14
      dateext
      # audit-20261224.ndjson still ends in .ndjson, so the Collector finds it after a longer break too
      extension .ndjson
      create 0600 sap-mcp sap-mcp
  }
  ```

  Don't use `copytruncate`: records written between the copy and the cut are lost.

## Records in the output of pods

`containers.yaml` expects the names of the [Kubernetes example](../kubernetes/README.md). Run it on every node, for
example as a DaemonSet, with `/var/log/pods` mounted for reading and a directory of the node for
`/var/lib/otelcol/file_storage`. Reading `/var/log/pods` usually takes the user `0`.

Kubernetes deletes the output of a pod with the pod, and rotates it by size. What the Collector hasn't read by
then is gone, so alert when it stops.

## What arrives

- One log entry per record. Its body is the record as an object, its time is the record's `time`, and the
  resource has `service.name`, and for pods the names of the pod and its namespace.
- `instance_id` and `seq` identify a record. The Collector can deliver one twice, so remove duplicates by
  these two. A number that is missing is a record that was lost.
- The Collector tries again for as long as the SIEM can't be reached or answers 429, 502, 503 or 504, and keeps
  on the disk what waits. **It drops what the SIEM refuses in any other way**, such as 401 for a wrong token.
  Try the credentials first, and watch the Collector's own log. In a file the records are still there.
- A line that a crash cut off arrives as text.

The records are confidential: use HTTPS, and decide who may read them in the SIEM.

## What CI checks

[`tests/collector/run.ts`](../../tests/collector/run.ts) runs both configurations as they are here, with records of
the built server and a small HTTP server as the SIEM. Every record has to arrive as it was written, although the
SIEM is away for a while, the file is rotated meanwhile and the Collector restarts. The job for the Kubernetes
example makes sure that a node keeps the records where `containers.yaml` looks for them, and in that form. Not
covered: a real SIEM, TLS and a DaemonSet.
