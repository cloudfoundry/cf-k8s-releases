{{/*
Comma-separated list of every doppler pod's stable StatefulSet DNS address.
Consumers (reverse_log_proxy, trafficcontroller) must dial every doppler to
receive the complete log stream, so this tracks doppler.replicas.
*/}}
{{- define "loggregator.dopplerAddrs" -}}
{{- $addrs := list -}}
{{- range $i := until (int .Values.doppler.replicas) -}}
{{- $addrs = append $addrs (printf "doppler-%d.doppler.%s.svc.cluster.local:%v" $i $.Release.Namespace $.Values.doppler.grpcPort) -}}
{{- end -}}
{{- join "," $addrs -}}
{{- end -}}

{{/* Extract the listener port while retaining http.address as the gateway setting. */}}
{{- define "loggregator.gatewayPort" -}}
{{- $address := .Values.reverseLogProxyGateway.http.address -}}
{{- if not (regexMatch "^([^:]*|\\[[^]]+\\]):[0-9]+$" $address) -}}
{{- fail "reverseLogProxyGateway.http.address must be a host:port address with a numeric port" -}}
{{- end -}}
{{- $port := last (splitList ":" $address) | int -}}
{{- if or (lt $port 1) (gt $port 65535) -}}
{{- fail "reverseLogProxyGateway.http.address port must be between 1 and 65535" -}}
{{- end -}}
{{- $port -}}
{{- end -}}
