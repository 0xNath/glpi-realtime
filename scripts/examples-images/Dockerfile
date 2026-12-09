# The images scripts/check-examples.sh runs the examples of deploy/ through, one stage
# each (the stage name is how the script refers to it). Not built: written as a
# Dockerfile so that Dependabot proposes their new versions.
FROM docker.io/library/nginx:1.31.10 AS nginx
FROM docker.io/library/httpd:2.4.70 AS httpd
FROM docker.io/library/caddy:2.11.9 AS caddy
FROM docker.io/valkey/valkey:9.1 AS valkey
FROM docker.io/prom/prometheus:v3.16.0 AS prometheus
# Distributions scripts/check-packages.sh installs the server's packages in.
FROM docker.io/library/debian:13 AS debian
FROM docker.io/library/ubuntu:25.10 AS ubuntu
FROM docker.io/library/almalinux:10 AS almalinux
