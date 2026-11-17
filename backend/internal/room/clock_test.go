package room_test

import (
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/room/roomtest"
)

func TestFakeClockFiresInDeadlineOrder(t *testing.T) {
	c := roomtest.NewClock()
	var got []string
	c.AfterFunc(3*time.Second, func() { got = append(got, "c") })
	c.AfterFunc(1*time.Second, func() { got = append(got, "a") })
	c.AfterFunc(1*time.Second, func() { got = append(got, "a2") }) // tie: creation order
	c.AfterFunc(2*time.Second, func() { got = append(got, "b") })
	c.Advance(2500 * time.Millisecond)
	if want := "a,a2,b"; join(got) != want {
		t.Fatalf("after 2.5s fired %s, want %s", join(got), want)
	}
	if !c.Now().Equal(roomtest.Epoch.Add(2500 * time.Millisecond)) {
		t.Fatalf("Now = %v", c.Now())
	}
	c.Advance(time.Second)
	if join(got) != "a,a2,b,c" {
		t.Fatalf("fired %s", join(got))
	}
	if c.Pending() != 0 {
		t.Fatalf("pending = %d", c.Pending())
	}
}

func join(s []string) string {
	out := ""
	for i, x := range s {
		if i > 0 {
			out += ","
		}
		out += x
	}
	return out
}

func TestFakeClockStopAndNested(t *testing.T) {
	c := roomtest.NewClock()
	fired := 0
	tm := c.AfterFunc(time.Second, func() { fired++ })
	if !tm.Stop() || tm.Stop() {
		t.Fatal("Stop must report true once, then false")
	}
	// a callback that schedules a timer due inside the same Advance
	var at []time.Duration
	c.AfterFunc(time.Second, func() {
		at = append(at, c.Now().Sub(roomtest.Epoch))
		c.AfterFunc(time.Second, func() { at = append(at, c.Now().Sub(roomtest.Epoch)) })
	})
	c.Advance(5 * time.Second)
	if fired != 0 {
		t.Fatal("stopped timer fired")
	}
	if len(at) != 2 || at[0] != time.Second || at[1] != 2*time.Second {
		t.Fatalf("nested firing times = %v, want [1s 2s] (clock set to each deadline)", at)
	}
}

func TestFakeClockTicker(t *testing.T) {
	c := roomtest.NewClock()
	tk := c.NewTicker(time.Second)
	c.Advance(3 * time.Second) // cap-1 channel: a slow reader misses ticks
	n := 0
	for {
		select {
		case <-tk.C():
			n++
			continue
		default:
		}
		break
	}
	if n != 1 {
		t.Fatalf("buffered ticks = %d, want 1", n)
	}
	tk.Stop()
	if c.Pending() != 0 {
		t.Fatalf("pending after Stop = %d", c.Pending())
	}
	c.Advance(time.Hour)
	select {
	case <-tk.C():
		t.Fatal("stopped ticker ticked")
	default:
	}
}

func TestFakeClockSet(t *testing.T) {
	c := roomtest.NewClock()
	fired := false
	c.AfterFunc(time.Minute, func() { fired = true })
	c.Set(roomtest.Epoch.Add(-time.Hour)) // backwards: nothing fires
	if fired {
		t.Fatal("backward Set fired a timer")
	}
	c.Set(roomtest.Epoch.Add(2 * time.Hour))
	if !fired || !c.Now().Equal(roomtest.Epoch.Add(2*time.Hour)) {
		t.Fatalf("forward Set: fired=%v now=%v", fired, c.Now())
	}
}

func TestRealClockSatisfiesInterface(t *testing.T) {
	var c room.Clock = room.RealClock{}
	done := make(chan struct{})
	c.AfterFunc(time.Millisecond, func() { close(done) })
	<-done
	tk := c.NewTicker(time.Millisecond)
	<-tk.C()
	tk.Stop()
}
