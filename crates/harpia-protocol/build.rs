fn main() {
    println!("cargo:rerun-if-env-changed=HARPIA_BUILD_CHANNEL");
}
