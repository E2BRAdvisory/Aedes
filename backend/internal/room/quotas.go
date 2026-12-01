package room

// quota is the operator's value v limited by the maximum of the protocol: zero (unset), a negative value and a value above
// the maximum are the maximum itself (the router and the snapshot budgets are sized for the wire limits).
func quota(v, protocolMax int) int {
	if v <= 0 || v > protocolMax {
		return protocolMax
	}
	return v
}
