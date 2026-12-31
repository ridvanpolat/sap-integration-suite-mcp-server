# Kubernetes example

Manifests that run the Streamable HTTP transport with two replicas, applied with Kustomize
(`kubectl apply -k`). Adapt them to your cluster; they are a starting point, not a Helm chart.

| File | Contents |
|---|---|
| `namespace.yaml` | Namespace `sap-mcp`, enforcing the restricted Pod Security Standard |
| `configmap.yaml` | Settings that are not secret: issuer, audience, allowed hosts, stateless mode, tool profile |
| `deployment.yaml` | Two replicas as user 1000 with a read-only root filesystem, probes, preStop pause, limits |
| `service.yaml` | ClusterIP Service, port 80 to the container's port 3000 |
| `poddisruptionbudget.yaml` | Keeps one replica serving while nodes are drained |
| `networkpolicy.yaml` | Inbound on the HTTP port only; outbound DNS and HTTPS, without link-local addresses |

Requirements: Kubernetes 1.30 or later (the preStop `sleep` action), an OAuth 2.0 / OIDC issuer for
the clients' access tokens, and an ingress controller or gateway for access from outside the
cluster (not included). The NetworkPolicy takes effect only with a network plugin that enforces it.

## Deploy

1. **Pin the image.** `deployment.yaml` names the release by tag. Verify the release and pin its
   digest in `kustomization.yaml`:

   ```bash
   gh attestation verify oci://ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:<version> --owner ridvanpolat
   docker buildx imagetools inspect ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:<version>
   ```

   ```yaml
   images:
     - name: ghcr.io/ridvanpolat/sap-integration-suite-mcp-server
       digest: sha256:<digest of the image index>
   ```

2. **Edit `configmap.yaml`**: `MCP_AUTH_ISSUER`, `MCP_AUTH_AUDIENCE`, and in `MCP_ALLOWED_HOSTS`
   the host names your clients use. Requests with any other `Host` header are refused.

3. **Create the namespace and the Secret** with the SAP settings of the domains you use (the
   `SAP_*` variables of [`.env.example`](../../.env.example)). `kubectl` reads `KEY=value` lines
   and keeps quotes as part of the value, so write the values without quotes.

   ```bash
   kubectl apply -f deploy/kubernetes/namespace.yaml
   kubectl -n sap-mcp create secret generic sap-integration-suite-mcp-server --from-env-file=sap.env
   ```

   A Secret that is read as variables needs a restart after every change. To replace secrets without one, or to
   sign in at SAP with a client certificate, mount them as files:
   [Credentials from files](../../docs/operations.md#credentials-from-files).

4. **Apply and wait for the rollout.**

   ```bash
   kubectl apply -k deploy/kubernetes
   kubectl -n sap-mcp rollout status deployment/sap-integration-suite-mcp-server
   ```

5. **Expose `/mcp`** through your ingress controller or gateway over HTTPS, for example as
   `https://mcp.example.com/mcp` to the Service on port 80. Set `MCP_TRUST_PROXY` to the number of
   proxies in front of the pods (for example `1`), so that the rate limit sees client addresses.
   Allow requests to run longer than `SAP_TIMEOUT_MS` at the proxy, and turn off response
   buffering, so that streamed responses arrive while a call runs.

## Design notes

- **Replicas and sessions.** `MCP_STATELESS=true` lets any replica answer any request, so no
  session affinity is needed (ADR 0004). Without it, run one replica or route on `Mcp-Session-Id`
  at the gateway. Stateless mode has no `GET /mcp` notification stream; see section 7 of the
  [operations runbook](../../docs/operations.md).
- **One SAP identity per Deployment.** Each replica calls SAP with the credentials of the Secret.
  Run a separate Deployment per SAP tenant or identity.
- **Pod security.** User and group 1000 (the image's `node` user), no privilege escalation, all
  capabilities dropped, the runtime's default seccomp profile, a read-only root filesystem with
  `/tmp` in memory, no service account token, and no Service environment variables
  (`enableServiceLinks: false`; a Service named `mcp` would otherwise set `MCP_PORT`).
- **Shutdown.** The preStop pause (5 s) gives endpoints and load balancers time to stop sending
  requests. Then SIGTERM: `/readyz` answers 503, new requests receive 503 with `Retry-After`,
  calls in progress finish within `MCP_SHUTDOWN_GRACE_MS` (10 s by default), and the process
  exits. Raise `terminationGracePeriodSeconds` (30 s) when you raise `MCP_SHUTDOWN_GRACE_MS`.
- **Resources.** The requests and the 512 MiB memory limit follow the capacity model in
  [performance.md](../../docs/performance.md).
- **Metrics** are off. To scrape them, set `MCP_METRICS_PORT` (for example `9464`) and
  `MCP_METRICS_HOST=0.0.0.0`, add the container port, and allow it in the NetworkPolicy for your
  Prometheus only.
- **Audit records** are off. `MCP_AUDIT_OUTPUT: stderr` writes them to the container's output, because the root
  filesystem is read-only and a file in `/tmp` ends with the pod. Something has to pick them up on the node:
  [deploy/opentelemetry-collector](../opentelemetry-collector/README.md).
- **Approvals** are off. With `MCP_APPROVAL: confirm` (`configmap.yaml`) every replica needs the same
  `MCP_STATE_KEY`, which belongs in the Secret. `MCP_STATELESS: "true"`, which this example sets, leaves clients
  of revisions before 2026-07-28 without a session, so they can't be asked and their changes are refused.
  `MCP_APPROVAL: grant` works for one process: set `replicas: 1` and `strategy: { type: Recreate }`, and leave
  `poddisruptionbudget.yaml` out, because it would block the draining of the node. The
  [runbook](../../docs/operations.md#changes-with-approval) says why. The NetworkPolicy already lets the server
  fetch the issuer's keys over HTTPS.
- **NetworkPolicy.** Outbound rules cover IPv4. On IPv6 or dual-stack clusters add an `::/0` rule
  for port 443, and add a rule for an OpenTelemetry collector if tracing is on.

## What CI checks

CI deploys this directory to a kind cluster through the overlay in
[`tests/kubernetes`](../../tests/kubernetes/kustomization.yaml), with the image built from the
commit, no inbound authentication and a placeholder tenant. The Deployment must roll out in the
restricted namespace, and the Service must answer `initialize` and `tools/list` without a session.
Not covered by CI: ingress controllers, NetworkPolicy enforcement, autoscaling and real SAP tenants.
