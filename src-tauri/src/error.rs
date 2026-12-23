use serde::Serialize;

/// Unified error shape returned to the frontend.
/// `.mdz` related codes reuse the MDZip spec §16.5 `ERR_*` names.
#[derive(Debug, Clone, Serialize)]
pub struct AppError {
    pub code: String,
    pub message: String,
}

impl AppError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl From<mdzip_core::MdzError> for AppError {
    fn from(e: mdzip_core::MdzError) -> Self {
        Self {
            code: e.code().as_str().to_string(),
            message: e.message().to_string(),
        }
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        Self::new("ERR_IO", e.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;