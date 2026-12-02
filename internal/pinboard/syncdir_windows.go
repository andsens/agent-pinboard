package pinboard

// syncDir does nothing: Windows refuses to flush a directory handle opened for reading, which is all Go opens
func syncDir(string) error { return nil }
