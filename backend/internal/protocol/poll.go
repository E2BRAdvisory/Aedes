package protocol

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// Poll payloads (02 section 5.15). Poll texts are plaintext (never sealed): the
// hub validates and tallies them. One vote per voter is enforced by the hub.

// Poll limits.
const (
	PollsPerRoomMax     = 20  // polls per room
	PollQuestionMaxLen  = 300 // code points
	PollOptionsMin      = 2
	PollOptionsMax      = 10  // after normalisation and de-duplication
	PollOptionMaxLen    = 120 // code points
	PollRawOptionsMax   = 20  // raw option entries inspected
	PollVoterNameMaxLen = 60  // code points
	// PollRetractVote is the option value that retracts a vote.
	PollRetractVote = -1
)

// foldKey returns a case-insensitive comparison key of s: every rune is mapped
// to the smallest member of its Unicode simple case-folding orbit, so "A", "a"
// and "K"/"K"/"k" collapse as strings.EqualFold would.
func foldKey(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		lowest := r
		for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
			if f < lowest {
				lowest = f
			}
		}
		b.WriteRune(lowest)
	}
	return b.String()
}

// PollCreate opens a poll (C to S).
type PollCreate struct {
	Question  string   `json:"question"`
	Options   []string `json:"options"` // raw: only the first 20 entries are inspected
	Anonymous bool     `json:"anonymous"`
}

// Validate normalises and checks the poll. The question is single-line,
// 1..300 code points (empty: poll.question_required). Only the first
// PollRawOptionsMax option entries are inspected, the rest are ignored; each is
// normalised (single-line, at most 120 code points, longer is rejected), empty
// ones are dropped, and duplicates are dropped case-insensitively keeping the
// first spelling. Options is replaced by that cleaned list, which must have
// 2..10 entries (otherwise poll.invalid_options).
func (p *PollCreate) Validate(v *Validator) error {
	q, err := v.Text("question", p.Question, TextOpts{Max: PollQuestionMaxLen})
	if err != nil {
		return err
	}
	if q == "" {
		return NewError(CodePollQuestionRequired, v.pointer("question"), "question is required")
	}
	p.Question = q
	raw := p.Options
	if len(raw) > PollRawOptionsMax {
		raw = raw[:PollRawOptionsMax]
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for i, o := range raw {
		o, err = v.At("options").AtIndex(i).Text("", o, TextOpts{Max: PollOptionMaxLen})
		if err != nil {
			return err
		}
		if o == "" {
			continue
		}
		k := foldKey(o)
		if _, dup := seen[k]; dup {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, o)
	}
	if len(out) < PollOptionsMin || len(out) > PollOptionsMax {
		return NewError(CodePollInvalidOptions, v.pointer("options"), "a poll needs 2 to 10 distinct options")
	}
	p.Options = out
	return nil
}

// PollCreateResult is the ack result of poll.create (S to C).
type PollCreateResult struct {
	PollID string `json:"pollId"`
}

// PollVote casts or retracts a vote (C to S).
type PollVote struct {
	PollID string `json:"pollId"`
	Option int    `json:"option"` // -1..len(options)-1; -1 retracts
}

// Validate checks pollId and that option is -1..9 (poll.invalid_option otherwise). The upper bound for the
// poll at hand (len(options)-1) is checked by the hub (poll.invalid_option).
func (p *PollVote) Validate(v *Validator) error {
	if err := v.UUIDv7("pollId", p.PollID); err != nil {
		return err
	}
	if p.Option < PollRetractVote || p.Option > PollOptionsMax-1 {
		return NewError(CodePollInvalidOption, v.pointer("option"), "option out of range")
	}
	return nil
}

// PollRef names a poll (poll.close, poll.delete; C to S).
type PollRef struct {
	PollID string `json:"pollId"`
}

// Validate checks pollId.
func (p *PollRef) Validate(v *Validator) error { return v.UUIDv7("pollId", p.PollID) }

// PollListRequest is the poll.list request (C to S, "{}").
type PollListRequest struct{}

// Validate accepts any object: the request carries no fields.
func (PollListRequest) Validate(*Validator) error { return nil }

// PollOptionView is one option as a recipient sees it (S to C).
type PollOptionView struct {
	Text   string   `json:"text"`
	Votes  int      `json:"votes"`
	Voters []string `json:"voters,omitempty"` // names; omitted when anonymous
}

// PollView is a poll serialised for one recipient (S to C).
type PollView struct {
	ID          string           `json:"id"`
	Question    string           `json:"question"`
	Anonymous   bool             `json:"anonymous"`
	Open        bool             `json:"open"`
	CreatedAt   int64            `json:"createdAt"`
	CreatorName string           `json:"creatorName"`
	IsMine      bool             `json:"isMine"`
	MyVote      int              `json:"myVote"` // -1 = none
	TotalVotes  int              `json:"totalVotes"`
	Options     []PollOptionView `json:"options"`
}

// PollList is the full set of polls for one recipient (ack result and push; S to C).
type PollList struct {
	Polls []PollView `json:"polls"`
}

// PollUpdate announces a created, voted or closed poll (S to C).
type PollUpdate struct {
	Poll      PollView `json:"poll"`
	CreatedBy string   `json:"createdBy,omitempty"`
	ClosedBy  string   `json:"closedBy,omitempty"`
}

// PollDeleted announces a deleted poll (S to C).
type PollDeleted struct {
	PollID    string `json:"pollId"`
	DeletedBy string `json:"deletedBy"`
}

// Validate checks the limits that 02 section 5.15 writes down for a poll as a
// recipient sees it: a question of 1..PollQuestionMaxLen code points,
// PollOptionsMin..PollOptionsMax options of 1..PollOptionMaxLen code points, voter
// names of at most PollVoterNameMaxLen code points, and no voter names when the
// poll is anonymous.
func (p *PollView) Validate(v *Validator) error {
	if n := utf8.RuneCountInString(p.Question); n < 1 || n > PollQuestionMaxLen {
		return v.Fail("question", "question length out of range")
	}
	if err := validateRequiredList(v, "options", p.Options == nil); err != nil {
		return err
	}
	if err := v.Count("options", len(p.Options), PollOptionsMin, PollOptionsMax); err != nil {
		return err
	}
	for i := range p.Options {
		o, ov := &p.Options[i], v.At("options").AtIndex(i)
		if n := utf8.RuneCountInString(o.Text); n < 1 || n > PollOptionMaxLen {
			return ov.Fail("text", "option length out of range")
		}
		if p.Anonymous && len(o.Voters) > 0 {
			return ov.Fail("voters", "voters are omitted when the poll is anonymous")
		}
		for j, name := range o.Voters {
			if utf8.RuneCountInString(name) > PollVoterNameMaxLen {
				return ov.At("voters").AtIndex(j).Fail("", "voter name too long")
			}
		}
	}
	return nil
}

// CheckInvariants adds the derived rules: the id is a UUIDv7 (the id that poll.vote,
// poll.close and poll.delete carry); the counts and the creation time are
// non-negative integers; myVote is -1 or the index of an option; and totalVotes is
// the sum of the option votes.
func (p *PollView) CheckInvariants(v *Validator) error {
	if err := v.UUIDv7("id", p.ID); err != nil {
		return err
	}
	if err := v.Int("createdAt", p.CreatedAt, 0, maxSafeInteger); err != nil {
		return err
	}
	var sum int64
	for i := range p.Options {
		if err := v.At("options").AtIndex(i).Int("votes", int64(p.Options[i].Votes), 0, maxSafeInteger); err != nil {
			return err
		}
		sum += int64(p.Options[i].Votes)
	}
	if sum != int64(p.TotalVotes) {
		return v.Fail("totalVotes", "totalVotes must be the sum of the option votes")
	}
	return v.Int("myVote", int64(p.MyVote), PollRetractVote, int64(len(p.Options))-1)
}
