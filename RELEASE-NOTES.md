# 0.2.1 public release candidate

- Prepares first-party core and its MessagePort staging adapter under MIT.
- No runtime behavior change from the private 0.2.0 build. Prior tarballs remain unchanged.
- Validated: reproducible local package; independent offline install; core and MessagePort staging tests using deterministic synthetic lease records and targets.
- Not validated for this candidate: HTTP/TCP relay, Unity, OS services, production gateway or production migration. It is a host library, not a server, launcher, or a live gateway drop-in.
- Nothing published. The marked-private package cannot be accidentally published; publication and removal of the guard require a separate decision. Use a fresh audited public Git root, not the private branch history.
