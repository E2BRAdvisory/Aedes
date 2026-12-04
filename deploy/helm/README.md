# Aedes Helm chart

Installs the Aedes server (signaling, rooms, auth, TURN credentials, AI gateway) and, optionally, coturn. It is the
packaged form of [`deploy/kubernetes/`](../kubernetes/): the same hardening, one replica, secrets as mounted files. Read
the [Kubernetes section of the self-hosting guide](../../docs/self-hosting.md#kubernetes) first.

Every release tag publishes the chart to GHCR with chart version = `appVersion` = the Aedes version, and attaches the
package to the GitHub Release:

```sh
helm show values oci://ghcr.io/e2bradvisory/charts/aedes --version <version>
helm install aedes oci://ghcr.io/e2bradvisory/charts/aedes --version <version> -n aedes -f my-values.yaml
helm test aedes -n aedes          # wget of /readyz through the Service
```

## Before installing

1. **Namespace.** Create it and enforce the `restricted` Pod Security level (the server pod meets it):
   `kubectl create namespace aedes && kubectl label namespace aedes pod-security.kubernetes.io/enforce=restricted`.
   `namespace.create: true` renders the Namespace object instead, but only works when something else applies it
   (`helm template | kubectl apply -f -`, Argo CD): `helm install` needs the namespace to exist already.
2. **Secrets.** No Secret is part of the chart. `secret.existingSecret` (default `aedes-secrets`) must hold `auth-secret` and,
   when TURN is used (`coturn.enabled` or `config.turn.turn_urls`), `turn-secret`; both at least 32 random characters:

   ```sh
   TURN_SECRET="$(openssl rand -hex 32)"
   kubectl -n aedes create secret generic aedes-secrets \
     --from-literal=auth-secret="$(openssl rand -hex 32)" --from-literal=turn-secret="$TURN_SECRET"
   kubectl -n aedes-turn create secret generic aedes-turn-secret --from-literal=turn-secret="$TURN_SECRET"   # with coturn
   ```

   With `externalSecrets.enabled` an External Secrets Operator `ExternalSecret` creates it from `externalSecrets.remoteKey`.
   Optional keys (`secret.oidcClientSecretKey`, `webhookSecretKey`, `gifKlipyKey`, `metricsTokenKey`, `slackSigningSecretKey`,
   `mattermostTokenKey`, `smtpPasswordKey`, `aiProviderSecretKeys`) are projected into the same volume and passed as the
   `*_FILE` variables; nothing secret ever goes into an environment value or the ConfigMap.
3. **`config.server.trusted_proxies`.** Behind an ingress, list the pod addresses of the ingress controller (e.g.
   `["10.42.0.0/16"]` on k3s), never a range where clients or other workloads live. Empty means every client looks like the
   controller; `helm install` prints a warning in that case.

## Main values

| Value | Default | Meaning |
|---|---|---|
| `image.repository` / `image.tag` | `ghcr.io/e2bradvisory/aedes` / `""` (= `appVersion`) | Server image; pin a digest with `tag: "<version>@sha256:…"`. |
| `replicaCount` | `1` | Only 0 or 1: rooms live in one process (`2` fails the rendering). |
| `config` | listen `:3000`, JSON logs | The server `config.yaml`; `extraConfig` is merged over it for any other key (AI providers, auth, webhook…). |
| `config.server.public_url` | `""` | Defaults to `https://<ingress.host>` when the ingress is enabled. |
| `secret.existingSecret` / `secret.mountPath` | `aedes-secrets` / `/run/secrets/aedes` | Secret mounted read-only as files. |
| `externalSecrets.*` | disabled | `ExternalSecret` (`external-secrets.io/v1`) that fills the secret. |
| `ingress.*` | disabled, class `nginx`, TLS on | Ingress with WebSocket-friendly ingress-nginx timeouts. |
| `issuer.*` | disabled | cert-manager ACME `Issuer`/`ClusterIssuer` (HTTP-01); `issuer.email` is required when created. |
| `networkPolicy.*` | enabled, `ingress-nginx` | Admits only the ingress controller namespace (and the `helm test` pod). Set `ingressNamespace` to yours. |
| `coturn.*` | disabled | coturn DaemonSet with `hostNetwork` in `coturn.namespace` (`aedes-turn`, Pod Security `privileged`) on the nodes matching `coturn.nodeSelector` (`aedes/turn: "true"`). Its configuration mirrors `docker/coturn/turnserver.conf`. |
| `goMemLimit` / `resources` | `900MiB` / 250m–2 CPU, 256Mi–1Gi | Keep `GOMEMLIMIT` below the memory limit. |
| `terminationGracePeriodSeconds` | `15` | Must stay above `config.server.shutdown_timeout` (10s). |

`helm show values` lists every value with its comment.

## Checks

`backend/helm_chart_test.go` renders the chart and checks the hardening, the configuration loaded by the real server
loader with every optional secret, the isolation of the `helm test` pod, the coturn configuration against `docker/`, and
that `Chart.yaml` follows the newest release of `CHANGELOG.md`:

```sh
helm lint --strict deploy/helm
go -C backend test -race -run 'TestHelmChart' .
```
