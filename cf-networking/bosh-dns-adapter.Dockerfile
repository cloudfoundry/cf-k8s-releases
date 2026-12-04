FROM --platform=$BUILDPLATFORM golang:alpine AS builder

ARG TARGETOS TARGETARCH

COPY --from=src . /networking-release/src
WORKDIR /networking-release/src/code.cloudfoundry.org

# Support both the pinned release and newer releases with commands under cmd/.
RUN package=code.cloudfoundry.org/bosh-dns-adapter; \
    if [ -d bosh-dns-adapter/cmd/bosh-dns-adapter ]; then package=$package/cmd/bosh-dns-adapter; fi; \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /usr/local/bin/bosh-dns-adapter "$package"

FROM gcr.io/distroless/static:latest

COPY --from=builder /usr/local/bin/bosh-dns-adapter /usr/local/bin/bosh-dns-adapter

ENTRYPOINT [ "/usr/local/bin/bosh-dns-adapter" ]
CMD [ "-c", "/bosh-dns-adapter/bosh-dns-adapter.json" ]
