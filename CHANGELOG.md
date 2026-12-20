## [1.4.3](https://github.com/sapieonic/magick-utils/compare/v1.4.2...v1.4.3) (2026-12-20)


### Bug Fixes

* **auth:** keep the tenant list out of the session cookie so many-tenant users can sign in ([#47](https://github.com/sapieonic/magick-utils/issues/47)) ([93af00b](https://github.com/sapieonic/magick-utils/commit/93af00b128c6202a2b882b5494944682cf7864d6))

## [1.4.2](https://github.com/sapieonic/magick-utils/compare/v1.4.1...v1.4.2) (2026-11-07)


### Bug Fixes

* **export:** fill sentiment and key_topics from core's calls-list analysis ([#46](https://github.com/sapieonic/magick-utils/issues/46)) ([09cf9a7](https://github.com/sapieonic/magick-utils/commit/09cf9a75296414ae171f04d88096f8e3a805b09c))

## [1.4.1](https://github.com/sapieonic/magick-utils/compare/v1.4.0...v1.4.1) (2026-10-03)


### Bug Fixes

* **worker:** flag incomplete upstream pulls and skip re-pulls on records freshness ([#43](https://github.com/sapieonic/magick-utils/issues/43)) ([cc3847a](https://github.com/sapieonic/magick-utils/commit/cc3847a3f967fdd99167c65bf29677c481e309c1))

# [1.4.0](https://github.com/sapieonic/magick-utils/compare/v1.3.10...v1.4.0) (2026-09-23)


### Features

* **brand:** add the Samarthya Analytics brand pack and cusui style levers ([#41](https://github.com/sapieonic/magick-utils/issues/41)) ([7c12581](https://github.com/sapieonic/magick-utils/commit/7c125816e9abdc491f21abe13a68fd2707d332dc)), closes [#17](https://github.com/sapieonic/magick-utils/issues/17) [#8f6a30](https://github.com/sapieonic/magick-utils/issues/8f6a30) [#946f35](https://github.com/sapieonic/magick-utils/issues/946f35) [#7a5a28](https://github.com/sapieonic/magick-utils/issues/7a5a28) [#b88f50](https://github.com/sapieonic/magick-utils/issues/b88f50) [#8f6a30](https://github.com/sapieonic/magick-utils/issues/8f6a30) [#8a6630](https://github.com/sapieonic/magick-utils/issues/8a6630)

## [1.3.10](https://github.com/sapieonic/magick-utils/compare/v1.3.9...v1.3.10) (2026-09-21)


### Bug Fixes

* ignore missing records collection when dropping the legacy index on boot ([#40](https://github.com/sapieonic/magick-utils/issues/40)) ([7defbc4](https://github.com/sapieonic/magick-utils/commit/7defbc497ca6920aa06515172b5712990019cda7))

## [1.3.9](https://github.com/sapieonic/magick-utils/compare/v1.3.8...v1.3.9) (2026-09-20)


### Bug Fixes

* **ingest:** route job-scoped reads by dispatch_type ([#39](https://github.com/sapieonic/magick-utils/issues/39)) ([2cc1035](https://github.com/sapieonic/magick-utils/commit/2cc103599238e13f47487d0b4dc94e51524dfe95))

## [1.3.8](https://github.com/sapieonic/magick-utils/compare/v1.3.7...v1.3.8) (2026-09-19)


### Bug Fixes

* stop a batch that ingests no records from publishing as "Up to date" ([#38](https://github.com/sapieonic/magick-utils/issues/38)) ([37c6f1a](https://github.com/sapieonic/magick-utils/commit/37c6f1a40ce303001a6979186f99aa83165a36a8)), closes [#23](https://github.com/sapieonic/magick-utils/issues/23)

## [1.3.7](https://github.com/sapieonic/magick-utils/compare/v1.3.6...v1.3.7) (2026-09-18)


### Bug Fixes

* **auth:** refresh the Firebase ID token so sessions stop expiring an hour after login ([#37](https://github.com/sapieonic/magick-utils/issues/37)) ([4d821f5](https://github.com/sapieonic/magick-utils/commit/4d821f58e61a0ebc2edfab759332ef54d07f9b7c))

## [1.3.6](https://github.com/sapieonic/magick-utils/compare/v1.3.5...v1.3.6) (2026-09-15)


### Bug Fixes

* serve Conversation sentiment and key topics from core's analysis rollup ([#36](https://github.com/sapieonic/magick-utils/issues/36)) ([9843cdb](https://github.com/sapieonic/magick-utils/commit/9843cdb972da1f938130df5ce3e8212ca1d54c03))

## [1.3.5](https://github.com/sapieonic/magick-utils/compare/v1.3.4...v1.3.5) (2026-09-12)


### Bug Fixes

* window the campaigns pager and make demo panels follow the date filter ([#35](https://github.com/sapieonic/magick-utils/issues/35)) ([0864dbc](https://github.com/sapieonic/magick-utils/commit/0864dbca36672287e636f588319884d33cef6280)), closes [#34](https://github.com/sapieonic/magick-utils/issues/34)

## [1.3.4](https://github.com/sapieonic/magick-utils/compare/v1.3.3...v1.3.4) (2026-09-11)


### Bug Fixes

* stop analytics showing seeded data and refreshes filling storage ([#34](https://github.com/sapieonic/magick-utils/issues/34)) ([8823703](https://github.com/sapieonic/magick-utils/commit/88237034a7af84c6a453ef40972596c4d85a5992))

## [1.3.3](https://github.com/sapieonic/magick-utils/compare/v1.3.2...v1.3.3) (2026-08-17)


### Bug Fixes

* pin dashboards to IST and show hourly connectivity ([#33](https://github.com/sapieonic/magick-utils/issues/33)) ([f9771aa](https://github.com/sapieonic/magick-utils/commit/f9771aa7664129a5718cf37d8ec71c5ad2ae7c08))

## [1.3.2](https://github.com/sapieonic/magick-utils/compare/v1.3.1...v1.3.2) (2026-08-17)


### Bug Fixes

* show app version and enforce five-day retention ([#32](https://github.com/sapieonic/magick-utils/issues/32)) ([9ee46ec](https://github.com/sapieonic/magick-utils/commit/9ee46ec6a79823312849e0afd0cf3c7def6a6cf2))

## [1.3.1](https://github.com/sapieonic/magick-utils/compare/v1.3.0...v1.3.1) (2026-08-13)


### Bug Fixes

* resume ingest after refresh instead of re-pulling ready batches ([#29](https://github.com/sapieonic/magick-utils/issues/29)) ([d6ab816](https://github.com/sapieonic/magick-utils/commit/d6ab816a9196aa73b18c13cf6740fd466c4aec87))

# [1.3.0](https://github.com/sapieonic/magick-utils/compare/v1.2.7...v1.3.0) (2026-08-12)


### Features

* add connect, outcome, short-call, and IVR panels to the dashboard ([#28](https://github.com/sapieonic/magick-utils/issues/28)) ([df080fb](https://github.com/sapieonic/magick-utils/commit/df080fbaee88e2da907a92843965c9f45cf4cb80))

## [1.2.7](https://github.com/sapieonic/magick-utils/compare/v1.2.6...v1.2.7) (2026-08-12)


### Bug Fixes

* restore dashboard volume from the campaign list ([#27](https://github.com/sapieonic/magick-utils/issues/27)) ([e07c183](https://github.com/sapieonic/magick-utils/commit/e07c183da5ab72f0e5fbe6974fb08fd08e9cbfaf))

## [1.2.6](https://github.com/sapieonic/magick-utils/compare/v1.2.5...v1.2.6) (2026-08-12)


### Bug Fixes

* unblock analytics ingest stuck on legacy batch locks ([#26](https://github.com/sapieonic/magick-utils/issues/26)) ([fc2a2bd](https://github.com/sapieonic/magick-utils/commit/fc2a2bda951c450c9e5b2bd4c6e3470205485c18)), closes [Pre-#25](https://github.com/Pre-/issues/25)

## [1.2.5](https://github.com/sapieonic/magick-utils/compare/v1.2.4...v1.2.5) (2026-08-12)


### Bug Fixes

* Harden ingestion publication flow ([#25](https://github.com/sapieonic/magick-utils/issues/25)) ([9feace7](https://github.com/sapieonic/magick-utils/commit/9feace7195c2345ae196de24a7357b39bd92bee3))

## [1.2.4](https://github.com/sapieonic/magick-utils/compare/v1.2.3...v1.2.4) (2026-08-12)


### Bug Fixes

* Handle duplicate ingestion record IDs ([#24](https://github.com/sapieonic/magick-utils/issues/24)) ([ab55bdd](https://github.com/sapieonic/magick-utils/commit/ab55bdd6a7909da013e849537d86e54fbd279664))

## [1.2.3](https://github.com/sapieonic/magick-utils/compare/v1.2.2...v1.2.3) (2026-08-11)


### Bug Fixes

* resume jobs after upstream rate limits ([#20](https://github.com/sapieonic/magick-utils/issues/20)) ([be07772](https://github.com/sapieonic/magick-utils/commit/be07772c12222761350d35ceb461871200d050bc))

## [1.2.2](https://github.com/sapieonic/magick-utils/compare/v1.2.1...v1.2.2) (2026-07-15)


### Bug Fixes

* Recover JSON from prose-wrapped LLM output ([#19](https://github.com/sapieonic/magick-utils/issues/19)) ([398816a](https://github.com/sapieonic/magick-utils/commit/398816a045ea930194cf9b5b7332e85a2e27b992))

## [1.2.1](https://github.com/sapieonic/magick-utils/compare/v1.2.0...v1.2.1) (2026-07-03)


### Bug Fixes

* Control insights model from backend ([#18](https://github.com/sapieonic/magick-utils/issues/18)) ([1a3b78f](https://github.com/sapieonic/magick-utils/commit/1a3b78f782c699660bbdeb1931986dfdb91155ed))

# [1.2.0](https://github.com/sapieonic/magick-utils/compare/v1.1.0...v1.2.0) (2026-06-27)


### Features

* add runtime whitelabeling via brand packs (BRAND env) ([#17](https://github.com/sapieonic/magick-utils/issues/17)) ([fd276c6](https://github.com/sapieonic/magick-utils/commit/fd276c6da0129f864855e4591bcf44ae08542bf2))

# [1.1.0](https://github.com/sapieonic/magick-utils/compare/v1.0.0...v1.1.0) (2026-06-27)


### Features

* add Comparative Insights (4a) and Best-Time-to-Reach heatmap (4b) ([#16](https://github.com/sapieonic/magick-utils/issues/16)) ([d561e50](https://github.com/sapieonic/magick-utils/commit/d561e509a63ee057be518d35ecfb9c7a53eaeede))

# 1.0.0 (2026-06-18)


### Bug Fixes

* redirect to login on session expiry (context 401 + app guard) ([#11](https://github.com/sapieonic/magick-utils/issues/11)) ([b519b64](https://github.com/sapieonic/magick-utils/commit/b519b64e9da4e2654eede737ba0498acc9822fb7)), closes [#9](https://github.com/sapieonic/magick-utils/issues/9)


### Features

* log all API requests and outgoing calls to Grafana ([#10](https://github.com/sapieonic/magick-utils/issues/10)) ([2e82c94](https://github.com/sapieonic/magick-utils/commit/2e82c948245dd0581bfba38c279a3350c4f4c4e5))
* MagickUtils analytics app — campaigns, analytics, AI insights, deployment ([#1](https://github.com/sapieonic/magick-utils/issues/1)) ([62c52af](https://github.com/sapieonic/magick-utils/commit/62c52af82531deba13df929f1a11f3de2138066f))
* real user greeting + cascading account picker ([#3](https://github.com/sapieonic/magick-utils/issues/3)) ([5070744](https://github.com/sapieonic/magick-utils/commit/5070744e1c7e02685bc15a62386a1bc66f02a155))
* ship server logs to Grafana via OpenTelemetry ([#8](https://github.com/sapieonic/magick-utils/issues/8)) ([3f92124](https://github.com/sapieonic/magick-utils/commit/3f921245187eba7c2b455eb9bd21529dc6163e5d))
