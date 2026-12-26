# Changelog

## [0.13.1](https://github.com/byzeni/rook/compare/v0.13.0...v0.13.1) (2026-12-26)


### Bug Fixes

* finish undecidable reviews and follow repository renames ([#22](https://github.com/byzeni/rook/issues/22)) ([d69ef4c](https://github.com/byzeni/rook/commit/d69ef4c6298534559faa5601f3b60c5f425aae05))

## [0.13.0](https://github.com/ZerNico/rook/compare/v0.12.0...v0.13.0) (2026-12-23)


### Features

* show how many posted comments were confirmed fixed ([#18](https://github.com/ZerNico/rook/issues/18)) ([58d0a46](https://github.com/ZerNico/rook/commit/58d0a468613a5af9f8c341944707ef1cf19133d7))


### Bug Fixes

* resolve fixed threads and don't confirm the same fix twice ([#19](https://github.com/ZerNico/rook/issues/19)) ([78de730](https://github.com/ZerNico/rook/commit/78de730d553203a63474794f9111d2a6bdbb5c29))

## [0.12.0](https://github.com/ZerNico/rook/compare/v0.11.0...v0.12.0) (2026-12-20)


### Features

* simplify investigation and make review output more trustworthy ([#16](https://github.com/ZerNico/rook/issues/16)) ([94879b3](https://github.com/ZerNico/rook/commit/94879b3da2de080093128683dd08d90f2e8b74e5))

## [0.11.0](https://github.com/ZerNico/rook/compare/v0.10.0...v0.11.0) (2026-12-20)


### Features

* preserve findings and review progress across interrupted reviews ([#14](https://github.com/ZerNico/rook/issues/14)) ([49d555f](https://github.com/ZerNico/rook/commit/49d555f6069517f236dd9e8eac04547d05818053))

## [0.10.0](https://github.com/ZerNico/rook/compare/v0.9.0...v0.10.0) (2026-12-18)


### Features

* answer replies in review threads and learn from them ([12f7fe2](https://github.com/ZerNico/rook/commit/12f7fe276c13606f9e170d5f95245c8c8c99f594))
* **benchmarks:** add six fresh held-out CodeRabbit cases ([811dcd2](https://github.com/ZerNico/rook/commit/811dcd23be13c7bb65d148d606c726d1b42f6ddb))
* **benchmarks:** compare Rook with addressed CodeRabbit comments on public PRs ([3889261](https://github.com/ZerNico/rook/commit/38892619469d8fc3db1c5540522593a6017e73df))
* **benchmarks:** measure the verifier on known defects and decoys ([7b22af0](https://github.com/ZerNico/rook/commit/7b22af063112f495aef51dc218faea5b04551076))
* check the change against its pull request description ([1491bd8](https://github.com/ZerNico/rook/commit/1491bd81b96ed6046d1b78fad033f0b4e8975742))
* handle pause, resume, full review, resolve and help commands on GitHub ([6eaea36](https://github.com/ZerNico/rook/commit/6eaea36982a4494b7e7f5e9fb93cf3e04fda5616))
* mark findings whose trigger the verifier corrected ([8a82106](https://github.com/ZerNico/rook/commit/8a8210667b5fa2c7e5c593ddd4336ae54e69f592))
* offer committable suggestions for one exact edit ([b5afae9](https://github.com/ZerNico/rook/commit/b5afae95c4862c9c62c9f9aba88b089cbdfeb219))
* resolve threads Rook verified as fixed ([6f51e02](https://github.com/ZerNico/rook/commit/6f51e02f9500b4f8577dd6f6fe8ff54e0df79997))
* **reviewer:** ask the investigator to propose defects in new code ([9d220cb](https://github.com/ZerNico/rook/commit/9d220cb9ba835bbb00d871d910018d6448a926ad))
* **reviewer:** let a conversation that finds new code grow the pass ([0f9610f](https://github.com/ZerNico/rook/commit/0f9610f20f30a947ba1d414333ec4b4d60aee8a8))
* **reviewer:** let an incomplete pass grow toward its ceiling while it progresses ([1cdb5f0](https://github.com/ZerNico/rook/commit/1cdb5f09b4c9fb15fd67941e3e6901f5af81c10e))
* **reviewer:** map review profiles like CodeRabbit ([6734501](https://github.com/ZerNico/rook/commit/67345011cb746eca09874466e7fee4202e511a50))
* **reviewer:** plan three read rounds for groups with substantial new logic ([8719dd5](https://github.com/ZerNico/rook/commit/8719dd57e63bc6508f8914fbf865b1616202bd3a))
* **reviewer:** recover replies cut at the output limit ([ef45280](https://github.com/ZerNico/rook/commit/ef45280cc5df8fbeae83b1129d0d96afcb994885))
* **reviewer:** verify new code at head and require every path to be guarded ([9daaeef](https://github.com/ZerNico/rook/commit/9daaeefdbfcb75db4b21cc306eafe1c278b2249f))
* **reviewer:** verify up to 20 candidates and keep distinct issues on one line ([7ae94ef](https://github.com/ZerNico/rook/commit/7ae94ef73950a1123eccc2173cb38244d5706b28))
* **web:** manage learnings and thread replies in Repositories ([172b5c6](https://github.com/ZerNico/rook/commit/172b5c60dc46bd8acbdd1e6f3766609b1f112b8a))
* **web:** show paused pull requests, thread outcomes and the resolve switch ([42e6b48](https://github.com/ZerNico/rook/commit/42e6b48712f13c5f99bb0c99884bb009276d7cf3))


### Bug Fixes

* answer from people with write access only ([a0d21cc](https://github.com/ZerNico/rook/commit/a0d21cc1cf44345893a646af7f4555296176dbc3))
* close smaller gaps in replies and learnings ([f67a860](https://github.com/ZerNico/rook/commit/f67a860fb31157fcc84c700136976ad1eb1fa8d8))
* hold learnings that would hide whole kinds of problems ([b88a8f2](https://github.com/ZerNico/rook/commit/b88a8f2b3a3f3e380905edfa63531b0d4b7963b4))
* match a verified fix to its own thread by line, never by title alone ([457af11](https://github.com/ZerNico/rook/commit/457af11e08d61746fcd20da2c9e557ef7d6b5c46))
* match learning paths in linear time ([3505887](https://github.com/ZerNico/rook/commit/3505887b876b64cab0327adb5eb7a09dfc4585ad))
* never let one review thread hold up commands or answers ([4f924c8](https://github.com/ZerNico/rook/commit/4f924c8e759d576f8e9953431161093f7059d530))
* never publish a review a pause stopped right before posting ([8d81b49](https://github.com/ZerNico/rook/commit/8d81b494b4dbd12ea4ebfadaea85228e6a62ca54))
* never resolve a thread again after a person reopened it ([378acd6](https://github.com/ZerNico/rook/commit/378acd6fda2bf53c6b0131f4774dce33464f2dc6))
* recheck the pull request right before answering ([84460b3](https://github.com/ZerNico/rook/commit/84460b30db6bd79d41e864ca53599173b36054a7))
* **reviewer:** budget the pull request description in prompt tokens ([e051bd6](https://github.com/ZerNico/rook/commit/e051bd607716d00aa3c9ead2039896852818bb60))
* **reviewer:** count unreported usage in verifier oracle spending ([ea34ceb](https://github.com/ZerNico/rook/commit/ea34cebe501b3fdfb4351fc5bc6ad89e18845e35))
* **reviewer:** do not report repeated or slower work as a defect ([d9ba9b5](https://github.com/ZerNico/rook/commit/d9ba9b5ef3fdd10d1af2d698c612ad3ee97de946))
* **reviewer:** have the verifier judge the trigger a claim states ([4f9add2](https://github.com/ZerNico/rook/commit/4f9add2a51388e65bab33b97c41c420b204e2d86))
* **reviewer:** keep a salvaged candidate when its restatement is invalid ([b0c06ca](https://github.com/ZerNico/rook/commit/b0c06caa4dd2f204ccb2a648a61b70e0a79040b7))
* **reviewer:** keep candidates of a cut reply when the larger retry drops them ([f82dc1e](https://github.com/ZerNico/rook/commit/f82dc1ed96208929bfb61fcd303ac53f616e17f7))
* **reviewer:** keep salvaged candidates when a conversation fails ([610a8e8](https://github.com/ZerNico/rook/commit/610a8e80843022276ce8bdf2748d568670b0d7e4))
* **reviewer:** let existing callers decide and judge uncalled code on its inputs ([a1ad6ca](https://github.com/ZerNico/rook/commit/a1ad6ca0335e96f77b36598d60146d37211b6d52))
* **reviewer:** merge what a cut follow-up finished with its retry ([8477928](https://github.com/ZerNico/rook/commit/8477928dacb4a6f79dc519bdb559d9648dc94de7))
* **reviewer:** never drop candidates beyond the number asked for ([de37594](https://github.com/ZerNico/rook/commit/de37594a6d85339815ba1dc4cc2adc08a728a4b4))
* **reviewer:** publish the trigger the verifier confirmed ([5b56a2f](https://github.com/ZerNico/rook/commit/5b56a2fd7e58c1861d12983c622115ad9d606bc8))
* **reviewer:** redact quoted keys, spaced values and any authorization header ([8f8374c](https://github.com/ZerNico/rook/commit/8f8374cddea7d5631ba877a2dfc42eec5b50158f))
* **reviewer:** stop the verifier entry point on broken repository settings ([cafeec4](https://github.com/ZerNico/rook/commit/cafeec41b15a13c38b10678580d4ed7a71d827e7))
* **reviewer:** tell issues on one line apart across passes ([72f63cc](https://github.com/ZerNico/rook/commit/72f63cc2cd1c724ec8f35a63eca3c87c727114a4))
* **reviewer:** treat a syntax error in a complete answer as a format problem ([3fee61f](https://github.com/ZerNico/rook/commit/3fee61f7a4b33182b920926e7c5b421116f5849e))
* **reviewer:** verify salvaged candidates when no group could be reviewed ([e936d64](https://github.com/ZerNico/rook/commit/e936d64f8d29fad375ad33036fb6122b2feaa5df))
* wait out GitHub trouble before a write instead of failing replies ([f4821ad](https://github.com/ZerNico/rook/commit/f4821adcfae56cb380781b34a2e9d0f0a49e4b02))

## [0.9.0](https://github.com/ZerNico/rook/compare/v0.8.0...v0.9.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* POST /api/reviews and POST /api/reviews/:id/continue no longer accept a token allowance, and Review no longer has autoContinue.

### Features

* post automatic reviews that leave a small, named gap ([c23db32](https://github.com/ZerNico/rook/commit/c23db32e89f51c207d4b3aae2d280c69cf77e9bb))
* remove budgeted automatic continuation ([433c335](https://github.com/ZerNico/rook/commit/433c3356908cea83abb43063aef483714add0278))
* **reviewer:** let groups read past their planned rounds ([47db7b8](https://github.com/ZerNico/rook/commit/47db7b8dba63eac60f983932ac7f2fbf06b29c50))
* **reviewer:** record what stopped an investigation with open files ([ab27daf](https://github.com/ZerNico/rook/commit/ab27daf6385dc5eac789e65a163929515cdb183c))
* **reviewer:** require a disposition for every assessed file ([ee31cf3](https://github.com/ZerNico/rook/commit/ee31cf3c2b9feca474549ca41fb3dded62df1570))
* **reviewer:** seed second looks with what the first look needed ([d939bd2](https://github.com/ZerNico/rook/commit/d939bd2f16b254dd00ec022afa72fa80cbeb4b9c))
* **web:** point older runs to the newer review of their pull request ([5c3ca08](https://github.com/ZerNico/rook/commit/5c3ca08bf297f5604d6795ede9f22fedb952ff1b))


### Bug Fixes

* keep provider error text out of posted reviews ([04741b9](https://github.com/ZerNico/rook/commit/04741b96b4cecf6a2f34d52d15bf0e374ed64d79))
* measure a posted gap over the run's own lines and name every file ([f36de29](https://github.com/ZerNico/rook/commit/f36de29ef604f78140ee7a921d618692aba7e4e6))
* **reviewer:** give loosely worded needs their second look ([2822a9c](https://github.com/ZerNico/rook/commit/2822a9c663ca15698b613fa59efcf9b8aedbc129))
* **reviewer:** never let reading past a share starve later groups ([7ca9960](https://github.com/ZerNico/rook/commit/7ca99605ca4aa9e54a44396463cf70501569491c))
* **server:** post a completed series over a review posted with a gap ([0b54615](https://github.com/ZerNico/rook/commit/0b546154bbd0d1530b41d6650a647b59fd0b4506))

## [0.8.0](https://github.com/ZerNico/rook/compare/v0.7.1...v0.8.0) (2026-12-16)


### Features

* **web:** make New review a quick action ([dccc174](https://github.com/ZerNico/rook/commit/dccc174dc9688388ea1a2cb22c256a4e5a9a0a9c))
* **web:** one quiet row per provider, honest test status ([e6fb533](https://github.com/ZerNico/rook/commit/e6fb53385ee0c7ce74571ebb808b66c1df502f2a))
* **web:** split Settings into sections with explicit limit choices ([8d05124](https://github.com/ZerNico/rook/commit/8d0512425eb713cc5dcc6569d7a4f5c0fb2810f6))

## [0.7.1](https://github.com/ZerNico/rook/compare/v0.7.0...v0.7.1) (2026-12-16)


### Bug Fixes

* clear the Checks warning once GitHub grants the permission ([b278b25](https://github.com/ZerNico/rook/commit/b278b25330de664a2b732222f4656d2fc6136379))
* **web:** drop the Needs attention group from the inbox ([817d650](https://github.com/ZerNico/rook/commit/817d650d4bf2bcbbc47295b9eb3b9daab5c60ea0))

## [0.7.0](https://github.com/ZerNico/rook/compare/v0.6.0...v0.7.0) (2026-12-16)


### Features

* group the high-level summary into release notes ([931a012](https://github.com/ZerNico/rook/commit/931a01248506cac14dce51f72ce66ac0a1d531b7))
* let the operator skip pull requests by author or title ([f003adc](https://github.com/ZerNico/rook/commit/f003adc1ea75f0f1ecb80d284e165d194ef96d4d))
* skip automatic reviews from the PR description ([2537138](https://github.com/ZerNico/rook/commit/25371386c695d847eb6baa8760e7e2d3adca94a2))
* **web:** redesign Repositories as a list beside one repository ([fdb16b3](https://github.com/ZerNico/rook/commit/fdb16b3c893973134dc140381e6d9aece3dccfe9))


### Bug Fixes

* **github:** recheck a missing checks permission before giving up ([4693b90](https://github.com/ZerNico/rook/commit/4693b90e8d4475995a8b8644b11c3e74f7ea7cd1))
* **web:** return from new review, honest setup summary, one set of terms ([6cee2c1](https://github.com/ZerNico/rook/commit/6cee2c1da9fb424f636a262c18d23e1ebb44558b))
* **web:** shorten the connection banner ([540c33e](https://github.com/ZerNico/rook/commit/540c33ed7ce1194651b49e8f602b6deb2f8fbaf0))

## [0.6.0](https://github.com/ZerNico/rook/compare/v0.5.0...v0.6.0) (2026-12-16)


### Features

* create GitHub Apps for organizations and return to setup ([0bd6c0f](https://github.com/ZerNico/rook/commit/0bd6c0f82c8332cde094faff537da24312fdc59b))
* **web:** add a guided first-run setup ([de98116](https://github.com/ZerNico/rook/commit/de981161cfd037ca60f0a3189c3b5fe4d9b00516))


### Bug Fixes

* pull build images from public mirrors pinned by digest ([131647c](https://github.com/ZerNico/rook/commit/131647cde9f7769a8fc2b5d2246e9234bd78247c))
* pull the SBOM scanner from the mirror too ([d505bce](https://github.com/ZerNico/rook/commit/d505bcef88202462da097cc47af9c9afda0be479))
* send the webhook configuration as the request body ([13ed914](https://github.com/ZerNico/rook/commit/13ed914c26597b9b14680817d0e742610e2b1590))

## [0.5.0](https://github.com/ZerNico/rook/compare/v0.4.2...v0.5.0) (2026-12-16)


### Features

* place the summary at a CodeRabbit placeholder and follow summary instructions ([5735fee](https://github.com/ZerNico/rook/commit/5735fee96639b4cf3f3befaaae4100ab8e08bac3))
* wake polling from GitHub webhooks and set up Apps from Rook ([b99930a](https://github.com/ZerNico/rook/commit/b99930a5d43b204e4ad0ffe483898fb2389fb2b4))


### Bug Fixes

* ask the reviewer for plain sentences without semicolons or dashes ([a976c84](https://github.com/ZerNico/rook/commit/a976c8445ce780a4cddd7d6cac599c6da54ad49e))
* give switches an even inset around the thumb ([2529e57](https://github.com/ZerNico/rook/commit/2529e5727186318a6513c8f5e716321d00c6b153))
* recheck earlier findings with tools and explain what Rook couldn't tell ([50aa9f6](https://github.com/ZerNico/rook/commit/50aa9f67f21c9ce2811d119db5d18070532188c4))

## [0.4.2](https://github.com/ZerNico/rook/compare/v0.4.1...v0.4.2) (2026-12-14)


### Bug Fixes

* stop sending If-Match when updating the PR description ([ee1340e](https://github.com/ZerNico/rook/commit/ee1340e9f3d00b11dab783987fdbde20698325c8))

## [0.4.1](https://github.com/ZerNico/rook/compare/v0.4.0...v0.4.1) (2026-12-14)


### Bug Fixes

* publish a finished continuation of an automatic review that may post ([5e20083](https://github.com/ZerNico/rook/commit/5e20083a3d116cfc844013bd1cb2cb9c9b83cc59))
* size default review budgets by conversation cost ([53406ca](https://github.com/ZerNico/rook/commit/53406ca3108967b59c04e3ab2668aa054d2b7f69))

## [0.4.0](https://github.com/ZerNico/rook/compare/v0.3.0...v0.4.0) (2026-12-14)


### Features

* stop reviews of merged pull requests, raise large-review limits and polish copy ([6a5ef9d](https://github.com/ZerNico/rook/commit/6a5ef9da5c9157d5ebeb9e59bdad5a09296be7d9))

## [0.3.0](https://github.com/ZerNico/rook/compare/v0.2.0...v0.3.0) (2026-12-14)


### Features

* scope automatic reviews, improve large PR coverage and simplify setup ([8f88aa0](https://github.com/ZerNico/rook/commit/8f88aa0af5eedc8866cbaa627e527d04df0489c6))

## [0.2.0](https://github.com/ZerNico/rook/compare/v0.1.0...v0.2.0) (2026-12-14)


### Features

* show live GitHub review progress and support pluggable code hosts ([518f014](https://github.com/ZerNico/rook/commit/518f0140e64df65718c250e937798e2284d7ff26))

## 0.1.0 (2026-12-13)


### Features

* introduce Rook, a self-hosted GitHub pull request reviewer ([679156e](https://github.com/ZerNico/rook/commit/679156efb68c045cb48de98698bb47bdd77e6535))
