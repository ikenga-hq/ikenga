//! Access to GitHub in the desktop app: there is one person here, so there is
//! nobody to give it to. The commands exist so that the same screens work; a
//! server with accounts answers them itself (`access::services`), and that is
//! where their arguments are described.

use serde_json::Value;

use crate::access::services::not_here;

const ONLY_ON_A_SERVER: &str =
    "requires_t1: Access can only be given on a server where everybody has their own account.";

fn no() -> Result<Value, String> {
    Err(ONLY_ON_A_SERVER.into())
}

#[tauri::command(rename_all = "snake_case")]
pub fn services() -> Value {
    not_here()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_key_test(key: String) -> Result<Value, String> {
    drop(zeroize::Zeroizing::new(key));
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_connect(key: String) -> Result<Value, String> {
    drop(zeroize::Zeroizing::new(key));
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_disconnect() -> Result<Value, String> {
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_repos() -> Result<Value, String> {
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_give() -> Result<Value, String> {
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_end() -> Result<Value, String> {
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_ask() -> Result<Value, String> {
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_request() -> Result<Value, String> {
    no()
}

#[tauri::command(rename_all = "snake_case")]
pub fn service_answer() -> Result<Value, String> {
    no()
}
