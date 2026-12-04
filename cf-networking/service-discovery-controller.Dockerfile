FROM --platform=$BUILDPLATFORM golang:alpine AS builder

ARG TARGETOS TARGETARCH

COPY --from=src . /networking-release/src
WORKDIR /networking-release/src/code.cloudfoundry.org

# Support both the pinned release and newer releases with commands under cmd/.
RUN package=code.cloudfoundry.org/service-discovery-controller; \
    if [ -d service-discovery-controller/cmd/service-discovery-controller ]; then package=$package/cmd/service-discovery-controller; fi; \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /usr/local/bin/service-discovery-controller "$package"

FROM gcr.io/distroless/static:latest

COPY --from=builder /usr/local/bin/service-discovery-controller /usr/local/bin/service-discovery-controller
ENTRYPOINT [ "/usr/local/bin/service-discovery-controller" ]
CMD [ "-c", "/service-discovery-controller/service-discovery-controller.json" ]
