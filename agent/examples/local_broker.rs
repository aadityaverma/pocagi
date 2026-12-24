//! A throwaway MQTT broker on 127.0.0.1, for tests of the programs. Prints its URL; stops when stdin closes.

#[path = "../tests/common/mod.rs"]
mod common;

fn main() {
    println!("{}", common::broker());
    let _ = std::io::Read::read_to_end(&mut std::io::stdin(), &mut Vec::new());
}
