FROM --platform=$BUILDPLATFORM golang:alpine AS builder

ARG TARGETOS TARGETARCH

COPY --from=src . /networking-release/src
WORKDIR /networking-release/src/code.cloudfoundry.org

RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /usr/local/bin/service-discovery-controller code.cloudfoundry.org/service-discovery-controller/cmd/service-discovery-controller
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /usr/local/bin/config-validator code.cloudfoundry.org/service-discovery-controller/cmd/config-validator

FROM gcr.io/distroless/static:latest

COPY --from=builder /usr/local/bin/service-discovery-controller /usr/local/bin/service-discovery-controller
COPY --from=builder /usr/local/bin/config-validator /usr/local/bin/config-validator
ENTRYPOINT [ "/usr/local/bin/service-discovery-controller" ]
CMD [ "-c", "/service-discovery-controller/service-discovery-controller.json" ]
