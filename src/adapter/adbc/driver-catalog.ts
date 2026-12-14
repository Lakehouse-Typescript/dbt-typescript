// Versions and SHA-256 values are pinned from dbt v2.0.15's dbt-adbc release data.
export const DBT_CDN_ADBC_DRIVERS = {
  bigquery: { backend: "bigquery", version: "0.21.0.dev+dbt0.21.25" },
  clickhouse: { backend: "clickhouse", version: "0.1.1" },
  databricks: { backend: "databricks", version: "0.21.0.dev+dbt0.21.15" },
  dbt: { backend: "dbt", version: "0.4.0+dbt0.1.13.g2679dc0", entrypoint: "AdbcDriverDbtInit" },
  redshift: { backend: "redshift", version: "0.21.0.dev+dbt0.18.11" },
  snowflake: { backend: "snowflake", version: "0.21.0.dev+dbt0.21.26", entrypoint: "SnowflakeDriverInit" },
  spark: { backend: "spark", version: "0.21.0.dev+dbt0.1.4" }
} as const;

export type DbtCdnAdbcDriverName = keyof typeof DBT_CDN_ADBC_DRIVERS;

export const DBT_CDN_ADBC_ADAPTER_DRIVERS: Readonly<Record<string, DbtCdnAdbcDriverName>> = {
  bigquery: "bigquery",
  clickhouse: "clickhouse",
  databricks: "databricks",
  lakecompute: "dbt",
  redshift: "redshift",
  snowflake: "snowflake",
  spark: "spark"
};

export interface DbtCdnAdbcChecksum {
  compressed: string;
  decompressed: string;
}

const checksumRows: ReadonlyArray<readonly [DbtCdnAdbcDriverName, string, string, string, string]> = [
  ["bigquery", "apple-darwin", "aarch64", "4a0deaff09e94a2e8fe7d40aa8a156fe277f3f58b282c95b583953953ae2ddd6", "4d8930260d6fd0dd59c58f3bf4e407b1f6a63c30e622942dfe75430bf8bdd359"],
  ["bigquery", "apple-darwin", "x86_64", "fcb285331416829c67926e38a4d52cdde06b9b1aa911d64778fcef9882ac7af3", "edbfc9187e11c740244b7c9a0995693ed43d3c8c69826b92e05c1ca3406fb469"],
  ["bigquery", "manylinux_2_17-linux-gnu", "aarch64", "d958ce12ff67ecc61ddb20fef915540826b140139c662353c4839443da7c6d5a", "f85b620f9d1808b55f2084c1ce4eada960dc60b2aa5b6b3873d10767ce3fbd54"],
  ["bigquery", "manylinux_2_17-linux-gnu", "x86_64", "2a7bb0a2563297a74d3e299c9583c3aa796d2b7a082b28280d3e5d15d0fde2b5", "96ac9790390dbd4059424f272c630211b29086e9e18aa92d8f3d0ccbc29f36bb"],
  ["bigquery", "pc-windows-msvc", "x86_64", "a7e10b6bf6ddda5dabe4f5b2717622f4b5e01d0355d40f668fd6ac32aaac8d07", "dae4a6d0051ca47ee1716e9308df505081266d1db84a30944fabf505b01f143b"],
  ["clickhouse", "apple-darwin", "aarch64", "f32488649f24e01dc5b1cb5a724ea50950b4e0b59520b3071ebd6439153e2610", "ae18004b82ff08b6d3ec8f1218ea18a0f87ac50adbe42f917d8e1ac4fa6006b7"],
  ["clickhouse", "manylinux_2_17-linux-gnu", "aarch64", "509cf895f7ae0c87e70118417798dcb2ef2568eb37293ad7a271aa503bd86b30", "43888169deb813ac67bd51794df3258c2d12ffd16436386c550e7b5d8d7e72df"],
  ["clickhouse", "manylinux_2_17-linux-gnu", "x86_64", "4d0d8fb910fd0b792b179b307ab53e3ede3bc051dcf97ecf8c51c04ff8f31bf7", "a77e803d2ea6e0ce0b7ff8b59fc72d00c577c9a39b6e38b383cbe68e7f8bb142"],
  ["clickhouse", "pc-windows-msvc", "x86_64", "d47397683f6eb486d809d6f29df47e3d3fbbd58d3a377dfba32665bedc353bb1", "19748f5a039dd968420b8d66677ec41e76f42d892b4327697fd9d22cda01051d"],
  ["databricks", "apple-darwin", "aarch64", "2fda431b630990e4648ff7e532658b752992ab66a46bf42b2cf88317a6101e13", "1515ff4f5d22ea8c00047c46eadab402b9c93b08d33f57cd23ed1545bcb37743"],
  ["databricks", "apple-darwin", "x86_64", "43bb398a9d45c34e0ef11c1318c599a028d21de0afb17fe7f5e9bcd9cd2221a9", "0a5c48e5310952fa50ea814d3edbc2be4471469f2343062c99bef52326320478"],
  ["databricks", "manylinux_2_17-linux-gnu", "aarch64", "3f1433bb0f98f40e8e34f90891b1c76f0e49b8434094e22f297bc79c3124bb7b", "43c2e4a6c3ae9bebd0c44d6f1672998aacb0f1adfa22cf920531e5c21460462f"],
  ["databricks", "manylinux_2_17-linux-gnu", "x86_64", "e221d0ec6f142ce2fc9eb010f25bc5f5f6fff061d929e786d449ac6f81357520", "28c89b0666c3bbe90200513acbd3e48880187eb0f78b041fa955b32c6f0dc446"],
  ["databricks", "pc-windows-msvc", "x86_64", "6eebceb3c2ec50c8b5632f90228d77043f1b119bc5b6ecf75e6c694dba0c4e11", "185039ba7628b0f0df06e9ea6c14d7448cd9e1869c2225490127ac9d49d715c7"],
  ["dbt", "apple-darwin", "aarch64", "9d6a67e4bd81850815ef7cbcc3ce321310e96dfb8ddc12f5c59ee65126fc34a9", "b9aa52f81af3ab9f4afd546a92c5de543e4a7d40da020d5ffb8f74e5b6989790"],
  ["dbt", "apple-darwin", "x86_64", "001efa55df3504d9345009f38ce5127169fa598f7514484c9587ab8ffea8195d", "2680eba526bf4ae23830583e51bb270041e067ce89d793d998f94cdb598eee64"],
  ["dbt", "manylinux_2_28-linux-gnu", "aarch64", "c1a5875ebd89fe354809309579f7c9ed92090e065b5dbaa972ee9abc9d74a5b7", "1d9500027b60b40a0da3d0201098045753ac9f8ea8677f32976b85b3f07dbf99"],
  ["dbt", "manylinux_2_28-linux-gnu", "x86_64", "2fd78d20bf1cfe93ce917ca8814bc4a5d1a56786d0fbdab4979219add27b1763", "48e53eb9b3c14ef1c664e9c25de4ed44f119402de4ef6250b899ff88f76f87c2"],
  ["dbt", "pc-windows-msvc", "x86_64", "1db3fd52604dc42c6e373af2892a04cc06a9a63457e0e27ffbc59d1defc3642a", "e50559725279c77a4b9d0f5d1df2ba2bfac34f5310b662394c79966380a469f1"],
  ["redshift", "apple-darwin", "aarch64", "47075843af4810658d2fc015ddbff0db0ef3f5efd3756cb0551d32c87e5d99cb", "e7891514919563df09728cf41b6bc0fe6e9fedee5c8454c1c628b6392dfb5cf5"],
  ["redshift", "apple-darwin", "x86_64", "b526ffe68b94f303f55e456d76ea3b6472bf2693b982b8bd0acc8880a54afa8e", "4d7f1b0ca39acb64721236fba76a6cd2d6aee1b39ed8173648951beac9497303"],
  ["redshift", "manylinux_2_17-linux-gnu", "aarch64", "07f57b7a756a12ee9f6fb0b008f626206de37378afb0bfbec5d98f1ff34c4131", "4406656240566f03e3fa9f49a827b303440c82b0c58a9ebc041228e9c0589322"],
  ["redshift", "manylinux_2_17-linux-gnu", "x86_64", "8fb81cb27afcdac3964dafae112f37ad76a9847a141d42762c088e3706d624d7", "9cec6d02c3d42295aaa2c41da7d1336d243af712bf702cec2cfbdb378ae93027"],
  ["redshift", "pc-windows-msvc", "x86_64", "16944de9f0b9192c98f01a8e2877d57bb6a66d97b765a21b41768d4ffb6d09db", "913b21c950e7d7f7edc626c032f3addb0327774c915622917b01c93056a97d8d"],
  ["snowflake", "apple-darwin", "aarch64", "6ce59e89fdd15c97b12c29e0d941ad082e4b4d7624872555e02ad2473bb3a4af", "ea8299da989ed2db4f3ae6323e351dcb799eaf16fdd6ec968f3cc8fa2243a261"],
  ["snowflake", "apple-darwin", "x86_64", "417952a97dc29e371a4d6332b4383c57b1941f836bcc59e402b7efdf9806cb9a", "bad6f1aeff81662246ab8e6e13567e99c87be5ac7046f83d2895dc6357ebe4a9"],
  ["snowflake", "manylinux_2_17-linux-gnu", "aarch64", "db4e65adfbb8d97fcd47dd5c7562927e030e38e0f4bb1209853a887dc53e6477", "9a8bdc87d225f0061f45bb325c1af2f0a41700718c6866272d900e10c94ecd6d"],
  ["snowflake", "manylinux_2_17-linux-gnu", "x86_64", "eb14f44283aead2aeda3569f45f3487e94f437c672fd579f924d128b16456487", "18a334d12a0ad3a4aac0314dd50c774b763fdfd850be3fde106b7de5c2a19531"],
  ["snowflake", "pc-windows-msvc", "x86_64", "a1c9bb086593afab24ca1adc0a2d055c11b1a2ad5ff0b28f5025ea4dd586b801", "b247111694023e9fb2bb94c4d9528978571cd8bc7bf09730501bcb2023a61a30"],
  ["spark", "apple-darwin", "aarch64", "d0fd8f66f84b2f348d9d4f72885e894ec795e1e75c52374ee2e55711cab7e1e7", "540f180dab9a5dea113be7f2fb6afbdfa12aa8e3612e84e4cf580cfd2c93f495"],
  ["spark", "apple-darwin", "x86_64", "c4b5788fcde780f0c95ac2414dc3d7c277ea258639972ca5b850b97026b62346", "979932d14e8b5980c705c012dd1cbbd57fc07da997d09a57dfe51c78d901b1cc"],
  ["spark", "manylinux_2_17-linux-gnu", "aarch64", "63e398dea7b4c289ae0eb0b07cb63f3df7b03fe080a41cf1bbcafffa1eb56468", "413cb0d8ba8d8ed99f0cbacdb8196278ff863bc2fb137cdcab1fe5a003841a2c"],
  ["spark", "manylinux_2_17-linux-gnu", "x86_64", "13e30b222b69d167568e23a9993f5af9567792143984293efcf9652e7e7f20a6", "74e338cafd439fbac80cf7fe680a092ad9e1c342487630f3d387ddec190bd658"],
  ["spark", "pc-windows-msvc", "x86_64", "49b61dd6c8658de8781bf72dbef94465304614febbbb5eea56a6c8735f219a36", "cc92ecaa794fc3149e300c0be5a6e9580c4eba42697b3623a5e068cf317f0584"]
];

export const DBT_CDN_ADBC_CHECKSUMS: ReadonlyMap<string, DbtCdnAdbcChecksum> = new Map(
  checksumRows.map(([name, platform, arch, compressed, decompressed]) => [
    `${name}|${platform}|${arch}`,
    { compressed, decompressed }
  ])
);
