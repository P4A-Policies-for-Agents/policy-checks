// Unit tests build a UnitTestBuilder but never call .local_mode(): the check fails.
pub fn configure() -> u32 {
    1
}

#[cfg(test)]
mod tests {
    use pdk_unit::UnitTestBuilder;

    #[test]
    fn passes_through() {
        let mut tester = UnitTestBuilder::default()
            .with_config(r#"{}"#)
            .with_entrypoint(crate::configure);
        let _ = &mut tester;
    }
}
