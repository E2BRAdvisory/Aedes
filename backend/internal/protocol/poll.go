package protocol

import (
	"strings"
	"unicode"
)

// Poll payloads (02 section 5.15). Poll texts are plaintext (never sealed): the
// hub validates and tallies them. One vote per voter is enforced by the hub.

// Poll limits.
const (
	PollMaxPerRoom     = 20  // polls per room
	PollQuestionMaxLen = 300 // code points
	PollMinOptions     = 2
	PollMaxOptions     = 10  // after normalisation and de-duplication
	PollOptionMaxLen   = 120 // code points
	PollMaxRawOptions  = 20  // raw option entries inspected
	PollVoterNameMax   = 60  // code points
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
// PollMaxRawOptions option entries are inspected, the rest are ignored; each is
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
	if len(raw) > PollMaxRawOptions {
		raw = raw[:PollMaxRawOptions]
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
	if len(out) < PollMinOptions || len(out) > PollMaxOptions {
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
	if p.Option < PollRetractVote || p.Option > PollMaxOptions-1 {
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
