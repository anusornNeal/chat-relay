// Window ownership is separate from Core and jobs. No transition stops the agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Hidden,
    Opening,
    Visible,
    Closing,
    Exiting,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Open {
    Create,
    Focus,
    Deferred,
}
pub struct Lifecycle {
    phase: Phase,
    reopen_after_close: bool,
}
impl Default for Lifecycle {
    fn default() -> Self {
        Self {
            phase: Phase::Hidden,
            reopen_after_close: false,
        }
    }
}
impl Lifecycle {
    pub fn open(&mut self) -> Open {
        match self.phase {
            Phase::Hidden => {
                self.phase = Phase::Opening;
                Open::Create
            }
            Phase::Visible => Open::Focus,
            Phase::Closing => {
                self.reopen_after_close = true;
                Open::Deferred
            }
            Phase::Opening | Phase::Exiting => Open::Deferred,
        }
    }
    pub fn opened(&mut self) -> bool {
        if self.phase != Phase::Opening {
            return false;
        }
        self.phase = Phase::Visible;
        true
    }
    pub fn open_failed(&mut self) {
        if self.phase == Phase::Opening {
            self.phase = Phase::Hidden;
        }
    }
    pub fn close(&mut self) -> bool {
        if !matches!(self.phase, Phase::Opening | Phase::Visible) {
            return false;
        }
        self.phase = Phase::Closing;
        self.reopen_after_close = false;
        true
    }
    pub fn close_failed(&mut self) {
        if self.phase == Phase::Closing {
            self.phase = Phase::Visible;
            self.reopen_after_close = false;
        }
    }
    pub fn destroyed(&mut self) -> bool {
        if self.phase == Phase::Exiting {
            return false;
        }
        self.phase = Phase::Hidden;
        std::mem::take(&mut self.reopen_after_close)
    }
    pub fn visible(&self) -> bool {
        self.phase == Phase::Visible
    }
    pub fn accepts_reads(&self) -> bool {
        matches!(self.phase, Phase::Opening | Phase::Visible)
    }
    pub fn exiting(&self) -> bool {
        self.phase == Phase::Exiting
    }
    pub fn exit(&mut self) {
        self.phase = Phase::Exiting;
        self.reopen_after_close = false;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeated_opens_share_one_creation() {
        let mut state = Lifecycle::default();
        assert_eq!(state.open(), Open::Create);
        assert_eq!(state.open(), Open::Deferred);
        assert!(state.opened());
        assert_eq!(state.open(), Open::Focus);
    }
    #[test]
    fn reopen_waits_until_previous_window_is_destroyed() {
        let mut state = Lifecycle::default();
        state.open();
        state.opened();
        assert!(state.close());
        assert_eq!(state.open(), Open::Deferred);
        assert!(
            !state.close(),
            "a repeated close does not cancel the pending explicit reopen"
        );
        assert!(state.destroyed());
        assert_eq!(state.open(), Open::Create);
        assert!(state.opened());
    }
    #[test]
    fn late_open_completion_cannot_undo_close_or_exit() {
        let mut state = Lifecycle::default();
        state.open();
        state.close();
        assert!(!state.opened());
        assert!(!state.visible());
        state.destroyed();
        state.open();
        state.exit();
        assert!(!state.opened());
        assert!(!state.destroyed());
        assert_eq!(state.open(), Open::Deferred);
        assert!(state.exiting());
    }
    #[test]
    fn failed_creation_can_retry_and_failed_close_stays_reachable() {
        let mut state = Lifecycle::default();
        state.open();
        state.open_failed();
        assert_eq!(state.open(), Open::Create);
        state.opened();
        state.close();
        state.close_failed();
        assert_eq!(state.open(), Open::Focus);
        assert!(state.visible());
    }
}
