# Hydra KZG trusted setup

The eight `hydra-kzg-g1-*.ts` chunks contain the 32,768 compressed G1 monomial
points (base64-encoded, 4,096 points per chunk) from Hydra 2.5.0's
`hydra-plutus/trusted_setup.json` (file SHA-256
`9749a8462e0f26ae1beed56f6dc538e4c4442eb08d0c66fcab8f0541135324d0`). Runtime
verification checks the decoded 1,572,864 bytes against SHA-256
`e55607d39649fbec38c5c4e4df70b0c8316f77c84dd23c1fc92feb3580145752`
before parsing a point.

The verifier accepts at most 32,767 TxOuts because a degree-32,767 accumulator
polynomial requires all 32,768 bundled monomial points.
