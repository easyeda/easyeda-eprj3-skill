# Native import bootstrap regression

This is an immutable offline snapshot of the isolated six-component filter
after native prepare/import, before the first accepted placement. The attempted
first operation was rejected without geometry dispatch. It is not a completed
PCB and not a production example.

`manifest.json` records the original paths, task revision and SHA-256 values.
`PCB1.epcb2` retains the saved native append log and embedded footprint records;
tests read it without modification. `source-contract.json` provides the original
component/net identities and declared concave board geometry.

Use `05-tests/interactive/placement-bootstrap.test.mjs` to replay the integration
path. It deliberately attaches the parsed outline object returned by
`readBoundNative`, preserving the condition that the original array-only helper
did not handle. No EDA session is opened by these tests.
