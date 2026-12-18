# Simulated Love feedback

## Story: Evaluate Love matches with feedback that has arrived

> As a reviewer of the Love matching simulation, I want each run to use the
> feedback that the planner has received by its simulated decision time.

### Use feedback from the current simulated time

The Love simulator can queue a feedback record with a future receipt time.
Include the record in the planner snapshot at that time and afterward.
Keep the feedback record in the simulator's state while it is pending.

```quint
pure def loveSimulationFeedbackReceived(receivedAt: int, now: int): bool = receivedAt <= now

pure def lawLoveSimulationFeedbackCannotAppearEarly(receivedAt: int, now: int): bool =
  now < receivedAt implies not(loveSimulationFeedbackReceived(receivedAt, now))

pure def lawLoveSimulationFeedbackAppearsAtReceipt(receivedAt: int): bool =
  loveSimulationFeedbackReceived(receivedAt, receivedAt)
```
