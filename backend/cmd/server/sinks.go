package main

import (
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// sinks.go holds the adapters between room events and the consumers that must not be
// imported by room (webhook, notify, metrics): cmd/server is the only place that knows
// both sides ([01] 2.5). Until the room manager is wired (P2-T26) nothing publishes,
// so the fan-out is built with no consumers; the webhook dispatcher (P2-T23), the
// notifier (P2-T25) and the metrics sink are added to newEventSinks as they land.

// namedSink is one consumer of room events. The name is the `sink` label of
// aedes_event_sink_dropped_total (room, webhook, notify, metrics).
type namedSink struct {
	name string
	sink room.EventSink
}

// fanoutSink is the room.EventSink handed to the RoomManager: it delivers every
// event to each consumer in order. It is immutable after construction, so it is safe
// for concurrent use. Consumers must not block (the room.EventSink contract; the
// manager already decouples the hubs from the sink with a bounded queue and its own
// delivery goroutine); the fan-out only adds isolation of failures: a consumer that
// panics loses that event, is reported through onFault, and does not keep the
// following consumers from receiving it.
type fanoutSink struct {
	sinks   []namedSink
	onFault func(name string, recovered any)
}

var _ room.EventSink = (*fanoutSink)(nil)

// newFanoutSink builds the fan-out. Nil consumers are dropped; onFault may be nil.
func newFanoutSink(onFault func(name string, recovered any), sinks ...namedSink) *fanoutSink {
	kept := make([]namedSink, 0, len(sinks))
	for _, s := range sinks {
		if s.sink != nil {
			kept = append(kept, s)
		}
	}
	return &fanoutSink{sinks: kept, onFault: onFault}
}

// Publish implements room.EventSink.
func (f *fanoutSink) Publish(e room.Event) {
	for _, s := range f.sinks {
		f.publishOne(s, e)
	}
}

func (f *fanoutSink) publishOne(s namedSink, e room.Event) {
	defer func() {
		if r := recover(); r != nil && f.onFault != nil {
			f.onFault(s.name, r)
		}
	}()
	s.sink.Publish(e)
}

// newEventSinks assembles the consumers of room events. It returns the fan-out the
// RoomManager will receive in P2-T26 (room.Config.Sink or equivalent).
func newEventSinks(onFault func(name string, recovered any)) *fanoutSink {
	return newFanoutSink(onFault)
}
