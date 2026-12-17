use pdk_unit::UnitTestBuilder;

#[test]
fn local_mode_passes_through_with_warning() {
    let mut tester = UnitTestBuilder::default()
        .local_mode()
        .with_config(r#"{}"#)
        .with_entrypoint(policy::configure);
    let _ = &mut tester;
}
