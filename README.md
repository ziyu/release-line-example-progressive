# Release Line Progressive Product Conformance

This repository is an isolated real-target conformance project for
`progressive-product-production@1`. It controls only the dedicated Cloudflare Worker
`release-line-example-progressive-target` through the separate `control` branch.

The `main` branch is immutable during a frozen runtime line. GitHub Actions update only
`control/traffic.json`, so every provider run remains bound to the exact onboarded source SHA.
