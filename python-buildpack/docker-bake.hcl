variable "REGISTRY_PREFIX" {
  default = ""
}

variable "BUILDPACK_VERSION" {
  # renovate: dataSource=github-releases depName=cloudfoundry/python-buildpack
  default = "1.9.10"
}

variable "IMAGE_VERSION" {
  # renovate: dataSource=github-releases depName=cloudfoundry/python-buildpack
  default = "1.9.10"
}

group "default" {
  targets = [ "python-buildpack" ]
}

target "python-buildpack" {
  tags = [ "${REGISTRY_PREFIX}python-buildpack:${IMAGE_VERSION}", "${REGISTRY_PREFIX}python-buildpack:latest" ]
  dockerfile = "../buildpacks.Dockerfile"

  args = {
    BUILDPACK_VERSION = BUILDPACK_VERSION
  }

  contexts = {
    "src" = "https://github.com/cloudfoundry/python-buildpack.git#v${BUILDPACK_VERSION}"
    "libbuildpack" = "https://github.com/cloudfoundry/libbuildpack.git"
  }
}
