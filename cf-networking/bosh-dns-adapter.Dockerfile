FROM --platform=$BUILDPLATFORM golang:alpine AS builder

ARG TARGETOS TARGETARCH

COPY --from=src . /networking-release/src
WORKDIR /networking-release/src/code.cloudfoundry.org

RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /usr/local/bin/bosh-dns-adapter code.cloudfoundry.org/bosh-dns-adapter/cmd/bosh-dns-adapter
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /usr/local/bin/config-validator code.cloudfoundry.org/bosh-dns-adapter/cmd/config-validator

FROM gcr.io/distroless/static:latest

COPY --from=builder /usr/local/bin/bosh-dns-adapter /usr/local/bin/bosh-dns-adapter
COPY --from=builder /usr/local/bin/config-validator /usr/local/bin/config-validator

ENTRYPOINT [ "/usr/local/bin/bosh-dns-adapter" ]
CMD [ "-c", "/bosh-dns-adapter/bosh-dns-adapter.json" ]
