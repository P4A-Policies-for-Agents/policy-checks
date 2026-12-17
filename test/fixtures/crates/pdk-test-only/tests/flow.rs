// Docker integration test (pdk-test). Out of scope for the unit-test check (#1379).
use pdk_test::pdk_test;

#[pdk_test]
async fn gateway_flow() -> anyhow::Result<()> {
    Ok(())
}
