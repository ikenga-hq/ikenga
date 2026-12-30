//! AI accounts in the desktop app: there is one person here, so there is
//! nobody to share a key with. The commands exist so that the same screens
//! work; a server with accounts answers them itself (`access::ai_key`).

use serde_json::Value;

use crate::access::ai_key::not_here;

const ONLY_ON_A_SERVER: &str =
    "requires_t1: A key can only be shared on a server where everybody has their own account.";

#[tauri::command(rename_all = "snake_case")]
pub fn ai_accounts() -> Value {
    not_here()
}

#[tauri::command(rename_all = "snake_case")]
pub fn ai_key_test(key: String) -> Result<Value, String> {
    drop(zeroize::Zeroizing::new(key));
    Err(ONLY_ON_A_SERVER.into())
}

#[tauri::command(rename_all = "snake_case")]
pub fn ai_key_share(name: String, key: String, r#use: Value) -> Result<Value, String> {
    drop(zeroize::Zeroizing::new(key));
    let _ = (name, r#use);
    Err(ONLY_ON_A_SERVER.into())
}

#[tauri::command(rename_all = "snake_case")]
pub fn ai_key_change(name: Option<String>, r#use: Option<Value>) -> Result<Value, String> {
    let _ = (name, r#use);
    Err(ONLY_ON_A_SERVER.into())
}

#[tauri::command(rename_all = "snake_case")]
pub fn ai_key_stop() -> Result<Value, String> {
    Err(ONLY_ON_A_SERVER.into())
}

#[tauri::command(rename_all = "snake_case")]
pub fn ai_account_default(account: String) -> Result<Value, String> {
    let _ = account;
    Err(ONLY_ON_A_SERVER.into())
}
