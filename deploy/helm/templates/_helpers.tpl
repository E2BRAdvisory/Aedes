{{/*
Expand the name of the chart.
*/}}
{{- define "aedes.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
If release name contains chart name it will be used as a full name.
*/}}
{{- define "aedes.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "aedes.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels.
*/}}
{{- define "aedes.labels" -}}
helm.sh/chart: {{ include "aedes.chart" . }}
{{ include "aedes.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: aedes
{{- end }}

{{/*
Selector labels.
*/}}
{{- define "aedes.selectorLabels" -}}
app.kubernetes.io/name: {{ include "aedes.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end }}

{{/*
Labels of the helm-test pod: deliberately NOT the selector labels (component: test, not server), so that the Service
and the NetworkPolicy of the server never select it.
*/}}
{{- define "aedes.testLabels" -}}
helm.sh/chart: {{ include "aedes.chart" . }}
app.kubernetes.io/name: {{ include "aedes.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: test
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: aedes
{{- end }}

{{/*
Common labels of the coturn objects (component: turn, never the server selector labels).
*/}}
{{- define "aedes.coturnLabels" -}}
helm.sh/chart: {{ include "aedes.chart" . }}
{{ include "aedes.coturnSelectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: aedes
{{- end }}

{{/*
Selector labels of the coturn DaemonSet.
*/}}
{{- define "aedes.coturnSelectorLabels" -}}
app.kubernetes.io/name: coturn
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: turn
{{- end }}

{{/*
Base name of the coturn objects, scoped to the release (two releases may share the TURN namespace).
*/}}
{{- define "aedes.coturnName" -}}
{{- printf "%s-coturn" (include "aedes.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
ServiceAccount name to use.
*/}}
{{- define "aedes.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "aedes.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Secret name holding *_FILE secrets.
*/}}
{{- define "aedes.secretName" -}}
{{- if and .Values.externalSecrets.enabled .Values.externalSecrets.targetName }}
{{- .Values.externalSecrets.targetName }}
{{- else }}
{{- required "secret.existingSecret is required" .Values.secret.existingSecret }}
{{- end }}
{{- end }}

{{/*
Cert-manager Issuer name.
*/}}
{{- define "aedes.issuerName" -}}
{{- default (printf "%s-issuer" (include "aedes.fullname" .)) .Values.issuer.name }}
{{- end }}

{{/*
Ingress TLS secret name.
*/}}
{{- define "aedes.tlsSecretName" -}}
{{- default (printf "%s-tls" (include "aedes.fullname" .)) .Values.ingress.tls.secretName }}
{{- end }}

{{/*
Whether TURN secret should be mounted into the Aedes container.
*/}}
{{- define "aedes.needTurnSecret" -}}
{{- $cfg := mergeOverwrite (deepCopy (.Values.config | default dict)) (deepCopy (.Values.extraConfig | default dict)) -}}
{{- $turn := ($cfg.turn | default dict) -}}
{{- $urls := ($turn.turn_urls | default list) -}}
{{- if or .Values.coturn.enabled (gt (len $urls) 0) -}}
true
{{- end -}}
{{- end }}

{{/*
Merged Aedes config.yaml content.
*/}}
{{- define "aedes.renderedConfig" -}}
{{- $base := deepCopy (.Values.config | default dict) -}}
{{- $extra := deepCopy (.Values.extraConfig | default dict) -}}
{{- $merged := mergeOverwrite $base $extra -}}
{{- $server := ($merged.server | default dict) -}}
{{- if and (not ($server.public_url)) .Values.ingress.enabled .Values.ingress.host -}}
{{- $scheme := ternary "https" "http" .Values.ingress.tls.enabled -}}
{{- $_ := set $server "public_url" (printf "%s://%s" $scheme .Values.ingress.host) -}}
{{- $_ := set $merged "server" $server -}}
{{- end -}}
{{- toYaml $merged -}}
{{- end }}
